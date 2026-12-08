import { readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import { isAPIError } from 'better-auth/api'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createBetterAuth, type KitBetterAuth } from '../better-auth-factory'
import { REDIRECT, setup as setupOidc } from '../oidc/oidc-login-flow.fixture'
import { cookies, oidcMigrations, pkceFields } from '../oidc/oidc-test.fixture'
import { keepRelativeRedirectsOnOrigin } from './redirect-targets'

const ORIGIN = 'https://auth.example.test'
const APP = 'https://app.example.test'
const OFF_ORIGIN = ['//other.example.test/path', 'https://other.example.test/path']

function setup(): KitBetterAuth {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  for (const migration of oidcMigrations(false)) sqlite.exec(readKitSchemaSql(migration))
  return createBetterAuth({
    database: createSqliteD1(sqlite),
    secret: crypto.randomUUID() + crypto.randomUUID(),
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN, APP],
    useSecureCookies: false,
    emailPort: { send: async () => ({ ok: true, transport: 'log' }) },
    emailConfig: {
      productName: 'Example',
      fallbackLocale: 'en',
      resolveRecipientLocale: () => null,
    },
    google: {
      clientId: 'google-client-id',
      clientSecret: crypto.randomUUID(),
      allowedDomains: ['example.test'],
    },
  })
}

async function send(auth: KitBetterAuth, request: Request) {
  try {
    return await auth.handler(request)
  } catch (error) {
    if (!isAPIError(error)) throw error
    return Response.json(error.body, { status: error.statusCode })
  }
}

function post(auth: KitBetterAuth, path: string, body: object) {
  return send(
    auth,
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify(body),
    }),
  )
}

function get(auth: KitBetterAuth, path: string, query: Record<string, string>) {
  return send(auth, new Request(`${ORIGIN}/api/auth${path}?${new URLSearchParams(query)}`))
}

describe('auth mount redirect targets', () => {
  it.each(['/login', `${APP}/login`])(
    'returns a Google error to the trusted login page %s',
    async (errorCallbackURL) => {
      const auth = setup()
      const start = await post(auth, '/sign-in/social', {
        provider: 'google',
        callbackURL: '/done',
        errorCallbackURL,
      })
      expect(start.status).toBe(200)
      const { url } = (await start.json()) as { url: string }
      const state = new URL(url).searchParams.get('state')
      const response = await send(
        auth,
        new Request(
          `${ORIGIN}/api/auth/callback/google?${new URLSearchParams({ state: state!, error: 'access_denied' })}`,
          { headers: { cookie: cookies(start) } },
        ),
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(`${errorCallbackURL}?error=access_denied`)
    },
  )

  it.each(OFF_ORIGIN)('refuses the off-origin target %s on every caller field', async (target) => {
    const auth = setup()
    const refusals = await Promise.all([
      post(auth, '/sign-in/social', { provider: 'google', callbackURL: target }),
      post(auth, '/sign-in/social', { provider: 'google', errorCallbackURL: target }),
      post(auth, '/sign-in/social', { provider: 'google', newUserCallbackURL: target }),
      post(auth, '/request-password-reset', { email: 'person@example.test', redirectTo: target }),
      get(auth, '/verify-email', { token: 'unknown', callbackURL: target }),
      get(auth, '/magic-link/verify', { token: 'unknown', errorCallbackURL: target }),
    ])
    const bodies = await Promise.all(
      refusals.map((response) => {
        expect(response.status).toBe(403)
        expect(response.headers.has('location')).toBe(false)
        return response.json()
      }),
    )
    expect(bodies).toMatchObject(
      refusals.map(() => ({ code: expect.stringMatching(/^INVALID_[A-Z_]*_URL$/) })),
    )
  })

  it('refuses an off-origin target on server calls, which carry no request origin', async () => {
    const auth = setup()
    const target = '//other.example.test/path'
    // Server calls reach Better Auth routes that the Kit port type does not list.
    const api = auth.api as unknown as Record<string, (input: { body: object }) => Promise<unknown>>
    const calls = [
      ['signInSocial', { provider: 'google', callbackURL: target }, 'INVALID_CALLBACK_URL'],
      [
        'signInSocial',
        { provider: 'google', errorCallbackURL: target },
        'INVALID_ERROR_CALLBACK_URL',
      ],
      [
        'signInSocial',
        { provider: 'google', newUserCallbackURL: target },
        'INVALID_NEW_USER_CALLBACK_URL',
      ],
      [
        'requestPasswordReset',
        { email: 'person@example.test', redirectTo: target },
        'INVALID_REDIRECT_URL',
      ],
    ] as const
    for (const [route, body, code] of calls) {
      await expect(api[route]({ body })).rejects.toMatchObject({ statusCode: 403, body: { code } })
    }
  })

  it('refuses a relative redirect from the mount that would leave the request origin', async () => {
    const { auth, client } = await setupOidc(true, ORIGIN, '//other.example.test/login')
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: REDIRECT,
      scope: 'openid',
      state: 'expected-state',
      ...(await pkceFields('a'.repeat(43))),
    })
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/auth/oauth2/authorize?${query}`, {
        headers: { accept: 'text/html' },
      }),
    )
    expect(response.status).toBe(403)
    expect(response.headers.has('location')).toBe(false)
  })
})

describe('relative redirects leaving the mount', () => {
  const request = new Request(`${ORIGIN}/api/auth/callback/google`)

  it.each([
    '//other.example.test/path?error=e',
    '/\\other.example.test/path',
    '\\\\other.example.test/path',
  ])('refuses %s and keeps the response cookies', async (location) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
    const cookie = 'state=; Max-Age=0; Path=/'
    const response = await keepRelativeRedirectsOnOrigin(
      async () => new Response(null, { status: 302, headers: { location, 'set-cookie': cookie } }),
    )(request)
    expect(response.status).toBe(403)
    expect(response.headers.has('location')).toBe(false)
    expect(response.headers.getSetCookie()).toEqual([cookie])
    expect(await response.json()).toEqual({
      code: 'INVALID_REDIRECT_URL',
      message: 'Invalid redirectURL',
    })
  })

  it.each([
    '/done?next=%2Fhome',
    `${ORIGIN}/done`,
    'https://client.example.test/callback?code=c&state=s',
  ])('passes %s unchanged', async (location) => {
    const original = new Response(null, { status: 302, headers: { location } })
    expect(await keepRelativeRedirectsOnOrigin(async () => original)(request)).toBe(original)
  })
})
