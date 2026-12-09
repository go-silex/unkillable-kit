/** @vitest-environment node */
// Staging and production auth cookies are `__Host-`: a sibling subdomain cannot set or shadow them
// with `Domain=<registrable domain>`, and the names it can set are never read (go-silex/unkillable-kit#612).
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KitBetterAuth } from '../better-auth-factory'
import {
  googleBoundary,
  ORIGIN,
  PASSWORD,
  request,
  setup,
  startGoogleLogin,
} from '../oidc/oidc-login-flow.fixture'
import { cookies } from '../oidc/oidc-test.fixture'
import { requestSessionCookie } from '../request/effective-session-cookie'
import { verifySessionCookie } from '../snapshot/cookie'

afterEach(() => vi.unstubAllGlobals())

/** Browsers store a `__Host-` cookie only with Secure, Path=/ and no Domain. */
function hostOnlyNames(response: Response) {
  return response.headers.getSetCookie().map((field) => {
    const [pair, ...attributes] = field.split(';').map((part) => part.trim().toLowerCase())
    expect(field).toMatch(/^__Host-/)
    expect(attributes, field).toContain('secure')
    expect(attributes, field).toContain('path=/')
    expect(
      attributes.some((attribute) => attribute.startsWith('domain=')),
      field,
    ).toBe(false)
    return field.slice(0, pair.indexOf('='))
  })
}

function cookieValue(response: Response, name: string) {
  const field = response.headers.getSetCookie().find((value) => value.startsWith(`${name}=`))
  return field?.split(';', 1)[0].slice(name.length + 1)
}

function signIn(auth: KitBetterAuth, rememberMe = true) {
  return request(auth, '/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ email: 'user@example.test', password: PASSWORD, rememberMe }),
  })
}

async function sessionUser(auth: KitBetterAuth, cookie: string) {
  const response = await request(auth, '/api/auth/get-session', { headers: { cookie } })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { user?: { email: string } } | null
  return body?.user?.email ?? null
}

describe('auth cookies with secure cookies on', () => {
  it('sets only __Host- cookies through sign-in, OAuth state, OIDC logout and sign-out', async () => {
    const { auth } = await setup(true)

    const signedIn = await signIn(auth, false)
    expect(signedIn.ok).toBe(true)
    expect(hostOnlyNames(signedIn)).toEqual(
      expect.arrayContaining(['__Host-kit_session', '__Host-better-auth.dont_remember']),
    )

    const google = await startGoogleLogin(auth, undefined)
    expect(google.status).toBe(200)
    expect(hostOnlyNames(google)).toEqual(['__Host-better-auth.state'])

    // Without an id_token_hint the provider stores its signed confirmation state in a cookie
    // named after the session cookie; Better Call moves its Path to / for the `__Host-` name.
    const session = cookies(signedIn)
    const logout = await request(auth, '/api/auth/oauth2/end-session', {
      headers: { cookie: session, accept: 'text/html' },
    })
    expect(logout.status).toBe(200)
    expect(hostOnlyNames(logout)).toEqual(['__Host-kit_session.oauth_logout_confirmation'])
    const confirmed = await request(auth, '/api/auth/oauth2/end-session/confirm', {
      method: 'POST',
      headers: {
        cookie: `${session}; ${cookies(logout)}`,
        origin: ORIGIN,
        accept: 'text/html',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'action=confirm',
    })
    expect(confirmed.status).toBe(200)
    expect(await confirmed.text()).toContain('data-oidc-logout-state="logged-out"')
    expect(hostOnlyNames(confirmed)).toEqual(
      expect.arrayContaining([
        '__Host-kit_session',
        '__Host-kit_session.oauth_logout_confirmation',
      ]),
    )
    expect(await sessionUser(auth, session)).toBeNull()

    const again = await signIn(auth)
    const signedOut = await request(auth, '/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie: cookies(again), origin: ORIGIN },
    })
    expect(signedOut.ok).toBe(true)
    expect(hostOnlyNames(signedOut)).toContain('__Host-kit_session')
  })

  it('never authenticates the session token under a name a sibling subdomain can set', async () => {
    const { auth } = await setup(true)
    const signedIn = await signIn(auth)
    const token = cookieValue(signedIn, '__Host-kit_session')
    expect(token).toBeTruthy()

    // Browsers trim only spaces and tabs, so `\u00a0__Host-` is not a `__Host-` cookie to them.
    const planted = ['__Secure-', '', '__host-', '\u00a0__Host-'].map(
      (prefix) => `${prefix}kit_session`,
    )
    for (const name of planted) {
      expect(await sessionUser(auth, `${name}=${token}`), name).toBeNull()
      const alone = requestSessionCookie(auth, `${name}=${token}`)
      expect(await verifySessionCookie(alone), name).toBeNull()
      // Sent first, as a longer-Path cookie is, it does not displace the genuine `__Host-` one.
      const first = `${name}=other; __Host-kit_session=${token}`
      expect(await sessionUser(auth, first), name).toBe('user@example.test')
      expect(await verifySessionCookie(requestSessionCookie(auth, first)), name).toBeTruthy()
    }
  })

  it('never binds a Google callback to OAuth state under a name a sibling subdomain can set', async () => {
    const { auth } = await setup(true)
    googleBoundary(true)
    const started = await startGoogleLogin(auth, undefined)
    const authorization = (await started.json()) as { url: string }
    const state = new URL(authorization.url).searchParams.get('state')
    expect(state).toBeTruthy()
    const value = cookieValue(started, '__Host-better-auth.state')
    expect(value).toBeTruthy()
    const callback = `/api/auth/callback/google?${new URLSearchParams({ code: 'google-authorization-code', state: state! })}`

    // The genuine name goes last: a refused callback leaves the stored state in place.
    for (const [name, genuine] of [
      ['__Secure-better-auth.state', false],
      ['better-auth.state', false],
      ['\u00a0__Host-better-auth.state', false],
      ['__Host-better-auth.state', true],
    ] as const) {
      const response = await request(auth, callback, {
        headers: { cookie: `${name}=${value}`, accept: 'text/html' },
      })
      expect(response.status, name).toBe(302)
      expect(Boolean(cookieValue(response, '__Host-kit_session')), name).toBe(genuine)
      expect(response.headers.get('location')?.includes('error='), name).toBe(!genuine)
    }
  })
})
