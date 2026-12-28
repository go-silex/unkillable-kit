/** @vitest-environment node */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { unstable_splitSqlQuery } from 'wrangler'
import type { OidcSignInResult } from './oidc-client'
import { cookies, oidcMigrations } from './oidc-test.fixture'

const ISSUER_ORIGIN = 'https://auth.example.test'
const APP_ORIGIN = 'https://client.example.test'
const CREDENTIALS = { email: 'user@example.test', password: crypto.randomUUID() }
const root = dirname(fileURLToPath(import.meta.url))

let miniflare: Miniflare
let issuerCookie: string
let userId: string
let registered: { clientId: string; clientSecret: string }

async function bundle(entry: URL) {
  const result = await build({
    entryPoints: [fileURLToPath(entry)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*'],
  })
  return result.outputFiles[0].text
}

async function migrate(worker: string, oidc: boolean) {
  const db = await miniflare.getD1Database('DB', worker)
  for (const migration of [...oidcMigrations(oidc), ...(oidc ? [] : ['0044_oidc_subjects.sql'])]) {
    const statements = unstable_splitSqlQuery(readKitSchemaSql(migration))
    await db.batch(statements.map((sql) => db.prepare(sql)))
  }
}

async function call(worker: 'issuer' | 'app', url: string, init: Record<string, unknown> = {}) {
  const fetcher = await miniflare.getWorker(worker)
  return fetcher.fetch(url, { redirect: 'manual', ...init })
}

function post(worker: 'issuer' | 'app', path: string, body: object) {
  const origin = worker === 'issuer' ? ISSUER_ORIGIN : APP_ORIGIN
  return call(worker, `${origin}/api/auth/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  })
}

beforeAll(async () => {
  const worker = (name: string, contents: string, id: string) => ({
    config: {
      name,
      compatibilityDate: '2026-07-01',
      compatibilityFlags: ['nodejs_compat'],
      // Permit each public origin through Miniflare's internal service-binding proxy.
      triggers: [
        {
          type: 'fetch' as const,
          pattern: `${new URL(name === 'issuer' ? ISSUER_ORIGIN : APP_ORIGIN).host}/*`,
        },
      ],
      env: {
        OIDC_ENABLED: { type: 'json' as const, value: name === 'issuer' },
        DB: { type: 'd1' as const, name, id: `00000000-0000-0000-0000-00000000000${id}` },
        DB_SECONDARY: {
          type: 'd1' as const,
          name: `${name}-secondary`,
          id: `00000000-0000-0000-0000-00000000001${id}`,
        },
      },
      manifest: {
        mainModule: 'worker.mjs',
        modulesRoot: root,
        modules: { 'worker.mjs': { type: 'esm' as const, contents } },
      },
    },
    dev: {
      outboundService: {
        type: 'fetcher' as const,
        // The App reaches the issuer over its public URL, as two deployed Workers would.
        handler: async (request: {
          url: string
          method: string
          headers: Iterable<[string, string]>
          text(): Promise<string>
        }) =>
          call('issuer', request.url, {
            method: request.method,
            headers: Object.fromEntries(request.headers),
            ...(request.method === 'POST' ? { body: await request.text() } : {}),
          }),
      },
    },
  })
  miniflare = new Miniflare({
    workers: [
      worker('issuer', await bundle(new URL('./oidc-worker.fixture.ts', import.meta.url)), '1'),
      worker('app', await bundle(new URL('./oidc-client-worker.fixture.ts', import.meta.url)), '2'),
    ],
  })
  await migrate('issuer', true)
  // The App has no provider schema, only its subject bindings: the client stores nothing.
  await migrate('app', false)
  const signup = await post('issuer', 'sign-up/email', { name: 'Example User', ...CREDENTIALS })
  expect(signup.status).toBe(200)
  userId = ((await signup.json()) as { user: { id: string } }).user.id
  issuerCookie = cookies(signup)
  const client = (await (
    await call('issuer', `${ISSUER_ORIGIN}/__test/register`, { headers: { cookie: issuerCookie } })
  ).json()) as { client_id: string; client_secret: string }
  registered = { clientId: client.client_id, clientSecret: client.client_secret }
}, 60_000)

afterAll(async () => {
  await miniflare?.dispose()
})

const appHeaders = (cookie?: string, client = registered) => ({
  'x-test-client': JSON.stringify(client),
  ...(cookie ? { cookie } : {}),
})

async function start(returnTo: string, client = registered) {
  const response = await call(
    'app',
    `${APP_ORIGIN}/start?returnTo=${encodeURIComponent(returnTo)}`,
    { headers: appHeaders(undefined, client) },
  )
  expect(response.status).toBe(302)
  return {
    authorize: new URL(response.headers.get('location') as string),
    cookie: cookies(response),
    setCookie: response.headers.getSetCookie(),
  }
}

/** Follows the authorization request with the browser's issuer session. */
async function authorize(url: URL) {
  const response = await call('issuer', url.href, {
    headers: { cookie: issuerCookie, accept: 'text/html' },
  })
  expect(response.status).toBe(302)
  const callback = new URL(response.headers.get('location') as string)
  expect(`${callback.origin}${callback.pathname}`).toBe(`${APP_ORIGIN}/callback`)
  return callback
}

async function complete(callback: URL, cookie: string, client = registered) {
  const response = await call('app', callback.href, { headers: appHeaders(cookie, client) })
  const text = await response.text()
  return { response, text, result: JSON.parse(text) as OidcSignInResult }
}

async function appRows() {
  const db = await miniflare.getD1Database('DB', 'app')
  return db
    .prepare(
      'SELECT (SELECT count(*) FROM user) AS users, (SELECT count(*) FROM session) AS sessions',
    )
    .first()
}

it('returns the verified provider identity to the App policy without writing to the App', async () => {
  const before = await appRows()
  const attempt = await start('/app/reports?page=2#top')
  expect(attempt.authorize.origin + attempt.authorize.pathname).toBe(
    `${ISSUER_ORIGIN}/api/auth/oauth2/authorize`,
  )
  expect(Object.fromEntries(attempt.authorize.searchParams)).toMatchObject({
    redirect_uri: `${APP_ORIGIN}/callback`,
    response_type: 'code',
    code_challenge_method: 'S256',
  })
  expect(attempt.setCookie).toHaveLength(1)
  expect(attempt.setCookie[0]).toMatch(
    /^__Host-kit-oidc-[\w-]{43}=[0-9a-f]+; Max-Age=3600; Path=\/; HttpOnly; SameSite=Lax; Secure$/,
  )

  const { response, text, result } = await complete(
    await authorize(attempt.authorize),
    attempt.cookie,
  )
  expect(result).toMatchObject({
    status: 'verified',
    identity: {
      issuer: `${ISSUER_ORIGIN}/api/auth`,
      subject: userId,
      claims: { email: CREDENTIALS.email },
    },
    returnTo: '/app/reports?page=2#top',
  })
  expect(response.headers.getSetCookie()).toEqual([
    `${attempt.cookie.split('=', 1)[0]}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; Secure`,
  ])
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(text).not.toMatch(/access_token|id_token|eyJ/)
  expect(await appRows()).toEqual(before)
})

it('verifies a callback once, even replayed with its original cookie', async () => {
  const attempt = await start('/app/a')
  const callback = await authorize(attempt.authorize)
  const outcomes = await Promise.all([1, 2, 3].map(() => complete(callback, attempt.cookie)))
  expect(outcomes.map(({ result }) => result.status).sort()).toEqual([
    'failed',
    'failed',
    'verified',
  ])
  expect((await complete(callback, attempt.cookie)).result.status).toBe('failed')
  // An ordinary browser has already dropped the cookie.
  expect((await complete(callback, '')).result.status).toBe('mismatched')
})

it('keeps concurrent browsers apart and leaves an attempt usable after a forged callback', async () => {
  const [mine, other] = [await start('/app/mine'), await start('/app/other')]
  const callback = await authorize(mine.authorize)
  const forged = await complete(callback, other.cookie)
  expect(forged.result).toEqual({ status: 'mismatched', returnTo: '/' })
  expect(forged.response.headers.getSetCookie()).toEqual([])
  expect((await complete(callback, mine.cookie)).result.status).toBe('verified')
  expect((await complete(await authorize(other.authorize), other.cookie)).result).toMatchObject({
    status: 'verified',
    returnTo: '/app/other',
  })
})

it('reports a cancelled flow and a refused client without any App write or credential', async () => {
  const before = await appRows()
  const attempt = await start('/app/a')
  const cancelled = new URL(`${APP_ORIGIN}/callback`)
  cancelled.search = new URLSearchParams({
    error: 'access_denied',
    error_description: 'private detail',
    state: attempt.authorize.searchParams.get('state') as string,
    iss: `${ISSUER_ORIGIN}/api/auth`,
  }).toString()
  expect((await complete(cancelled, attempt.cookie)).result).toEqual({
    status: 'cancelled',
    returnTo: '/app/a',
    code: 'access_denied',
  })

  const wrong = { ...registered, clientSecret: 'wrong-client-secret' }
  const refused = await start('/app/a', wrong)
  const outcome = await complete(await authorize(refused.authorize), refused.cookie, wrong)
  expect(outcome.result).toMatchObject({ status: 'failed', returnTo: '/app/a' })
  expect(outcome.result).toHaveProperty('code')
  expect(outcome.text).not.toContain('wrong-client-secret')
  expect(await appRows()).toEqual(before)
})

it('signs a bound subject in to the existing App User, never by matching email', async () => {
  const signIn = async (bind?: string) => {
    const attempt = await start('/app/a')
    const callback = await authorize(attempt.authorize)
    const response = await call('app', callback.href, {
      headers: {
        ...appHeaders(attempt.cookie),
        'x-test-sign-in': '1',
        ...(bind ? { 'x-test-bind': bind } : {}),
      },
    })
    return { response, attempt }
  }
  const local = { ...CREDENTIALS, name: 'Local' }
  const signup = await post('app', 'sign-up/email', local)
  const localId = ((await signup.json()) as { user: { id: string } }).user.id
  expect(localId).not.toBe(userId)
  expect((await signIn()).response.status).toBe(403)

  for (const bind of [localId, undefined]) {
    const { response, attempt } = await signIn(bind)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/app/a')
    const [attemptName] = attempt.cookie.split('=', 1)
    expect(response.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(new RegExp(`^${attemptName}=; Max-Age=0`)),
    )
    const session = await call('app', `${APP_ORIGIN}/api/auth/get-session`, {
      headers: { cookie: cookies(response) },
    })
    expect(await session.json()).toMatchObject({ user: { id: localId, name: 'Local' } })
  }
})

it('keeps standalone password sign-in working without client configuration', async () => {
  const account = { email: 'standalone@example.test', password: crypto.randomUUID() }
  expect((await post('app', 'sign-up/email', { name: 'Standalone', ...account })).status).toBe(200)
  const signedIn = await post('app', 'sign-in/email', account)
  expect(signedIn.status).toBe(200)
  const session = await call('app', `${APP_ORIGIN}/api/auth/get-session`, {
    headers: { cookie: cookies(signedIn) },
  })
  expect(await session.json()).toMatchObject({ user: { email: account.email } })
  expect((await call('app', `${APP_ORIGIN}/start`)).status).toBe(404)
})
