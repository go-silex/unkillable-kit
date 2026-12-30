/** @vitest-environment node */
import type { GenericEndpointContext } from '@better-auth/core'
import { AppError } from '@kit/core'
import type { AuthContext } from 'better-auth'
import { createJwk } from 'better-auth/plugins'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import type { KitBetterAuth } from '../better-auth-factory'
import type { BetterAuthLike } from '../better-auth-port'
import { createOidcClient, type OidcClient, type OidcSignInResult } from '../oidc/oidc-client'
import {
  continuation,
  cookies,
  fakeDate,
  ORIGIN,
  PASSWORD,
  REDIRECT,
  request,
  setup,
} from '../oidc/oidc-login-flow.fixture'
import { registerOidcClient } from '../oidc/oidc-provider'
import {
  BA_THROTTLE_LIMIT,
  BA_THROTTLE_WINDOW_MS,
  throttleBetterAuthRequest,
} from '../repos/ba-throttle'
import type { KitRepoDb } from '../repos/db-type'
import { rateLimitWindowStart } from '../repos/rate-limit'
import { rateLimitBuckets } from '../tenancy-schema'
import { counts } from '../testing/ba-throttle.test-support'
import { type BetterAuthHandlerEnv, createBetterAuthHandler } from './better-auth-handler'
import {
  BA_OIDC_CLIENT_LIMIT,
  BA_OIDC_FIRST_KEY_LIMIT,
  BA_OIDC_PUBLIC_LIMIT,
  BA_OIDC_REFUSED_LIMIT,
  BA_OIDC_UNVERIFIED_LIMIT,
} from './oidc-request-budget'

const ISSUER = `${ORIGIN}/api/auth`
const OTHER_REDIRECT = 'https://other.example.test/callback'
const START = Date.parse('2026-11-22T12:00:00Z')
const SHARED = '203.0.113.7'
const SEAL = crypto.randomUUID()

type Mount = (request: Request) => Promise<Response>
type RegisteredApp = { redirect: string; id: string; key: string }
type Person = { email: string; cookie?: string }
type TwoApps = {
  auth: KitBetterAuth
  db: KitRepoDb
  sqlite: { exec(sql: string): unknown; prepare(sql: string): unknown }
  first: RegisteredApp
  second: RegisteredApp
  mount: Mount
  /** A Product's own route: the Kit throttle, then the handler, without the shared wrapper. */
  custom: Mount
  /** The charge before OIDC budgets: the throttle gets a handle it does not know as a provider. */
  undivided: Mount
  fill(key: string, count: number): Promise<unknown>
}

/**
 * One provider and two confidential Kit clients. Browsers and App servers all present `ip`, the
 * worst case: one network, or `null` for a runtime that supplies no address.
 */
async function twoApps(ip: string | null): Promise<TwoApps> {
  fakeDate(START)
  const { auth, client, database, signupCookie, sqlite } = await setup(true)
  const db = drizzle(database as never) as unknown as KitRepoDb
  const other = await registerOidcClient(auth, {
    headers: new Headers({ cookie: signupCookie }),
    redirectUris: [OTHER_REDIRECT],
    firstParty: true,
  })
  const app = new Hono<BetterAuthHandlerEnv>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    c.set('betterAuth', auth)
    await next()
  })
  app.all('/api/auth/*', createBetterAuthHandler())
  const refusal = (error: unknown) =>
    Response.json({}, { status: error instanceof AppError ? error.status : 500 })
  app.onError(refusal)
  const addressed = (raw: Request) => {
    const sent = new Request(raw)
    if (ip && !sent.headers.has('cf-connecting-ip')) sent.headers.set('cf-connecting-ip', ip)
    return sent
  }
  const route = (throttled: BetterAuthLike) => async (raw: Request) => {
    const sent = addressed(raw)
    const sessionId = async () =>
      (await auth.api.getSession({ headers: sent.headers }))?.session.id ?? null
    try {
      const input = { request: sent, ip, sessionId, auth: throttled }
      const settle = await throttleBetterAuthRequest(db, input)
      const response = await auth.handler(sent)
      await settle?.(response, auth)
      return response
    } catch (error) {
      return refusal(error)
    }
  }
  return {
    auth,
    db,
    sqlite,
    first: { redirect: REDIRECT, id: client.client_id, key: client.client_secret },
    second: { redirect: OTHER_REDIRECT, id: other.client_id, key: other.client_secret! },
    mount: async (raw) => app.fetch(addressed(raw)),
    custom: route(auth),
    undivided: route({ api: auth.api }),
    fill: async (bucketKey, count) => {
      const windowStartMs = rateLimitWindowStart(Date.now(), BA_THROTTLE_WINDOW_MS)
      await db.insert(rateLimitBuckets).values({ bucketKey, windowStartMs, count })
    },
  }
}

function clientOf(mount: Mount, app: RegisteredApp) {
  return createOidcClient({
    issuer: ISSUER,
    clientId: app.id,
    clientSecret: app.key,
    callbackUrl: app.redirect,
    secret: SEAL,
    allowReturnTo: () => true,
    fetch: (url, init) => mount(new Request(url, init as RequestInit)),
  })
}

/** The browser's part of a flow, then the App callback. */
async function follow(mount: Mount, client: OidcClient, redirect: Response, person: Person) {
  const authorized = await mount(
    new Request(redirect.headers.get('location')!, {
      headers: { accept: 'text/html', ...(person.cookie ? { cookie: person.cookie } : {}) },
    }),
  )
  if (authorized.status !== 302) return authorized.status
  let callback = new URL(authorized.headers.get('location')!, ORIGIN)
  if (callback.pathname === '/login') {
    const signedIn = await mount(
      new Request(`${ISSUER}/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          email: person.email,
          password: PASSWORD,
          oauth_query: callback.search.slice(1),
        }),
      }),
    )
    if (!signedIn.ok) return signedIn.status
    person.cookie = cookies(signedIn)
    callback = await continuation(signedIn)
  }
  let result: OidcSignInResult | undefined
  await client.complete(
    new Request(callback, { headers: { cookie: cookies(redirect) } }),
    (outcome) => {
      result = outcome
      return new Response()
    },
  )
  return result!.status
}

/** Interactive sign-in to one App, return to the other, then a silent check of the first. */
async function visit(apps: TwoApps, mount: Mount, email: string) {
  const first = clientOf(mount, apps.first)
  const second = clientOf(mount, apps.second)
  const person: Person = { email }
  const outcomes: (string | number)[] = []
  try {
    outcomes.push(await follow(mount, first, await first.start('/'), person))
    outcomes.push(await follow(mount, second, await second.start('/'), person))
  } catch {
    return [...outcomes, 'not started']
  }
  const check = await first.revalidate({ sessionId: 'app-session' })
  outcomes.push(
    check.status === 'redirect' ? await follow(mount, first, check.response, person) : check.status,
  )
  return outcomes
}

/** Spending per bucket; session and e-mail buckets are totalled without their identifiers. */
async function spent({ db }: TwoApps) {
  const totals: Record<string, number> = {}
  for (const [key, count] of Object.entries(await counts(db))) {
    const name = key.replace(/^(ba-auth-(?:session|email)):.*/, '$1')
    totals[name] = (totals[name] ?? 0) + count
  }
  return totals
}

async function people(auth: KitBetterAuth, count: number) {
  const emails = ['user@example.test']
  while (emails.length < count) {
    const email = `user-${emails.length}@example.test`
    const signup = await request(auth, '/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ name: 'Example User', email, password: PASSWORD }),
    })
    expect(signup.ok).toBe(true)
    emails.push(email)
  }
  return emails
}

const exchange = (authorization?: string, body: Record<string, string> = {}) =>
  new Request(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: 'spent', ...body }),
  })
const basic = (id: string, key: string) => `Basic ${btoa(`${id}:${key}`)}`

const VERIFIED = ['verified', 'verified', 'verified']

describe.each([
  ['a shared address', SHARED, SHARED],
  ['no platform address', null, 'no-platform-ip'],
])('OpenID request accounting with %s', (_name, ip, address) => {
  it('charges the person only for the browser requests of a visit', async () => {
    const apps = await twoApps(ip)
    expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
    // Three authorization requests; the successful password sign-in repays its own charge.
    expect(await spent(apps)).toEqual({
      [`ba-auth:${address}`]: 3,
      'ba-auth-email': 1,
      'ba-auth-session': 2,
      [`ba-auth-oidc-public:${address}`]: 9,
      [`ba-auth-oidc-client:${apps.first.id}`]: 2,
      [`ba-auth-oidc-client:${apps.second.id}`]: 1,
    })
  })

  it('spent every request of the visit on the address before the split', async () => {
    const apps = await twoApps(ip)
    expect(await visit(apps, apps.undivided, 'user@example.test')).toEqual(VERIFIED)
    expect(await spent(apps)).toEqual({
      [`ba-auth:${address}`]: 15,
      'ba-auth-email': 1,
      'ba-auth-session': 2,
    })
  })

  it('lets four people visit where the undivided charge stops the second', async () => {
    const before = await twoApps(ip)
    const [one, two] = await people(before.auth, 2)
    expect(await visit(before, before.undivided, one)).toEqual(VERIFIED)
    // The second sign-in takes the last charges; the return to the other App cannot start.
    expect(await visit(before, before.undivided, two)).toEqual(['verified', 'not started'])
    expect((await spent(before))[`ba-auth:${address}`]).toBeGreaterThan(BA_THROTTLE_LIMIT)

    for (const name of ['mount', 'custom'] as const) {
      const after = await twoApps(ip)
      for (const email of await people(after.auth, 4)) {
        expect(await visit(after, after[name], email), name).toEqual(VERIFIED)
      }
      expect((await spent(after))[`ba-auth:${address}`], name).toBe(12)
    }
  })

  it('keeps one client working while another is exhausted, then recovers it', async () => {
    const apps = await twoApps(ip)
    await apps.fill(`ba-auth-oidc-client:${apps.first.id}`, BA_OIDC_CLIENT_LIMIT - 1)
    const person: Person = { email: 'user@example.test' }
    const signIn = async (app: RegisteredApp) => {
      const client = clientOf(apps.mount, app)
      return follow(apps.mount, client, await client.start('/'), person)
    }
    expect(await signIn(apps.first)).toBe('verified')
    expect(await signIn(apps.first)).toBe('failed')
    expect(await signIn(apps.second)).toBe('verified')
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS - 1)
    expect(await signIn(apps.first)).toBe('failed')
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect(await signIn(apps.first)).toBe('verified')
  })

  it('bounds refused exchanges without spending a client or sign-in allowance', async () => {
    const apps = await twoApps(ip)
    const { id, key } = apps.first
    const wrong = () => exchange(basic(id, crypto.randomUUID()))
    const refused = [
      exchange(),
      exchange(undefined, { client_id: id }),
      exchange(undefined, { client_id: id, client_secret: key }),
      exchange(basic('unknown-client', key)),
      exchange('Basic not-base64!'),
      exchange(`Bearer ${key}`),
      wrong(),
    ]
    for (const attempt of refused) {
      expect([400, 401]).toContain((await apps.mount(attempt)).status)
    }
    expect(await spent(apps)).toEqual({ [`ba-auth-oidc-refused:${address}`]: refused.length })
    for (let i = refused.length; i < BA_OIDC_REFUSED_LIMIT; i++) {
      expect((await apps.mount(wrong())).status).toBe(401)
    }
    expect((await apps.mount(wrong())).status).toBe(429)
    // The genuine clients and an interactive sign-in still work at the same address.
    expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect((await apps.mount(wrong())).status).toBe(401)
  })

  it('stops authenticating clients once refusals reach the ceiling, until the window ends', async () => {
    const apps = await twoApps(ip)
    const valid = () => exchange(basic(apps.first.id, apps.first.key))
    const lookups = () => {
      const reads = vi.spyOn(apps.sqlite, 'prepare')
      return () => reads.mock.calls.filter(([sql]) => /from "?oauth_client"?/i.test(sql)).length
    }
    const count = lookups()
    await apps.fill(`ba-auth-oidc-refused:${address}`, BA_OIDC_UNVERIFIED_LIMIT - 1)
    expect((await apps.mount(valid())).status).toBe(400)
    expect(count()).toBeGreaterThan(0)
    expect((await apps.mount(exchange(basic(apps.first.id, crypto.randomUUID())))).status).toBe(429)
    const reached = count()
    expect((await apps.mount(exchange(basic(apps.first.id, crypto.randomUUID())))).status).toBe(429)
    expect((await apps.mount(valid())).status).toBe(429)
    expect(count()).toBe(reached)
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect((await apps.mount(valid())).status).toBe(400)
  })

  it('does not carry a reached ceiling into the window that starts during the check', async () => {
    const apps = await twoApps(ip)
    const refusals = { [`ba-auth-oidc-refused:${address}`]: BA_OIDC_UNVERIFIED_LIMIT }
    await apps.fill(`ba-auth-oidc-refused:${address}`, BA_OIDC_UNVERIFIED_LIMIT)
    const prepare = apps.sqlite.prepare.bind(apps.sqlite)
    const statements: string[] = []
    vi.spyOn(apps.sqlite, 'prepare').mockImplementation((sql) => {
      statements.push(sql)
      if (/^select .*rate_limit_buckets/i.test(sql)) {
        vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
      }
      return prepare(sql)
    })
    const valid = () => apps.mount(exchange(basic(apps.first.id, apps.first.key)))
    expect((await valid()).status).toBe(429)
    expect(Date.now()).toBe(START + BA_THROTTLE_WINDOW_MS)
    expect(statements.some((sql) => sql.includes('oauth_client'))).toBe(false)
    expect(await spent(apps)).toEqual(refusals)
    expect((await valid()).status).toBe(400)
    expect(await spent(apps)).toEqual({
      ...refusals,
      [`ba-auth-oidc-client:${apps.first.id}`]: 1,
    })
  })

  it('bounds key reads that can create the first key, outside the sign-in budget', async () => {
    const apps = await twoApps(ip)
    const read = async () => (await apps.mount(new Request(`${ISSUER}/jwks`))).status
    await apps.fill(`ba-auth-oidc-first-key:${address}`, BA_OIDC_FIRST_KEY_LIMIT - 1)
    expect(await read()).toBe(200)
    // With a key, the full first-key budget no longer matters.
    expect(await read()).toBe(200)
    apps.sqlite.exec('DELETE FROM jwks')
    expect(await read()).toBe(429)
    expect(await spent(apps)).toEqual({
      [`ba-auth-oidc-first-key:${address}`]: BA_OIDC_FIRST_KEY_LIMIT + 1,
      [`ba-auth-oidc-public:${address}`]: 1,
    })
    // The refused read created nothing, and signing in still creates the key it needs.
    expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
    apps.sqlite.exec('DELETE FROM jwks')
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect(await read()).toBe(200)
  })

  it('serves more sign-ins than the first-key limit when App servers share an address', async () => {
    const apps = await twoApps(ip)
    const browsers = (await people(apps.auth, 3)).map((email, i) => {
      const person: Person = { email }
      const mount: Mount = (raw) => {
        const sent = new Request(raw)
        sent.headers.set('cf-connecting-ip', `198.51.100.${i + 1}`)
        return apps.mount(sent)
      }
      return { person, mount }
    })
    for (let i = 0; i <= BA_OIDC_FIRST_KEY_LIMIT; i++) {
      const { person, mount } = browsers[i % browsers.length]!
      const client = clientOf(apps.mount, apps.first)
      expect(await follow(mount, client, await client.start('/'), person), `${i}`).toBe('verified')
    }
  })

  it('serves the previous key beside a new one, and signs in with the new key', async () => {
    const apps = await twoApps(ip)
    const keys = async () => {
      const response = await apps.mount(new Request(`${ISSUER}/jwks`))
      return ((await response.json()) as { keys: { kid: string }[] }).keys
    }
    expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
    const [previous] = await keys()
    vi.setSystemTime(START + 1000)
    const context = await (apps.auth as unknown as { $context: Promise<AuthContext> }).$context
    const options = { jwks: { keyPairConfig: { alg: 'RS256' as const } } }
    const added = await createJwk({ context } as GenericEndpointContext, options)
    const served = await keys()
    expect(served).toHaveLength(2)
    expect(served).toContainEqual(previous)
    expect(served.map((key) => key.kid)).toContain(added.id)
    expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
  })

  it('keeps standalone sign-in and recovery limited, and recovers them at the window', async () => {
    const apps = await twoApps(ip)
    await apps.fill(`ba-auth:${address}`, BA_THROTTLE_LIMIT)
    const post = async (path: string, body: object) => {
      const sent = new Request(`${ISSUER}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email: 'user@example.test', ...body }),
      })
      return (await apps.mount(sent)).status
    }
    const signIn = () => post('/sign-in/email', { password: PASSWORD })
    const recover = () => post('/request-password-reset', {})
    expect([await signIn(), await recover()]).toEqual([429, 429])
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect([await signIn(), await recover()]).toEqual([200, 200])
  })

  it('serves public documents after the sign-in budget is full, up to their own limit', async () => {
    const apps = await twoApps(ip)
    await apps.fill(`ba-auth:${address}`, BA_THROTTLE_LIMIT)
    await apps.fill(`ba-auth-oidc-public:${address}`, BA_OIDC_PUBLIC_LIMIT - 5)
    const get = async (path: string, method = 'GET') =>
      (await apps.mount(new Request(`${ISSUER}${path}`, { method }))).status
    for (const path of ['openid-configuration', 'oauth-authorization-server']) {
      expect(await get(`/.well-known/${path}`), path).toBe(200)
      expect(await get(`/.well-known/${path}`, 'HEAD'), path).toBe(200)
    }
    // The first read creates the key, on its own budget; the next takes the last public charge.
    expect([await get('/jwks'), await get('/jwks'), await get('/jwks')]).toEqual([200, 200, 429])
    // Everything else, path variants included, still spends the full sign-in budget.
    for (const path of ['/jwks/', '/oauth2/userinfo', '/list-sessions', '/oauth2/authorize']) {
      expect(await get(path), path).toBe(429)
    }
    vi.setSystemTime(START + BA_THROTTLE_WINDOW_MS)
    expect(await get('/jwks')).toBe(200)
  })
})

it('charges the authenticated client for a failed exchange, whatever the request claims', async () => {
  const apps = await twoApps(SHARED)
  const claimed = exchange(basic(apps.first.id, apps.first.key), { client_id: apps.second.id })
  claimed.headers.set('x-forwarded-for', '198.51.100.1')
  expect((await apps.mount(claimed)).status).toBe(400)
  expect(await spent(apps)).toEqual({ [`ba-auth-oidc-client:${apps.first.id}`]: 1 })
})

it('refuses a disabled client and fails closed when clients cannot be read', async () => {
  const apps = await twoApps(SHARED)
  const valid = () => exchange(basic(apps.first.id, apps.first.key))
  apps.sqlite.exec('UPDATE oauth_client SET disabled = 1')
  expect((await apps.mount(valid())).status).toBe(401)
  expect(await spent(apps)).toEqual({ [`ba-auth-oidc-refused:${SHARED}`]: 1 })
  apps.sqlite.exec('ALTER TABLE oauth_client RENAME TO unavailable')
  expect((await apps.mount(valid())).status).toBe(500)
  expect(await spent(apps)).toEqual({ [`ba-auth-oidc-refused:${SHARED}`]: 1 })
})

it('verifies the next sign-in with the new key after the provider replaces its signing key', async () => {
  const apps = await twoApps(SHARED)
  const jwks = async () => (await apps.mount(new Request(`${ISSUER}/jwks`))).json()
  expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
  const previous = await jwks()
  apps.sqlite.exec('DELETE FROM jwks')
  expect(await visit(apps, apps.mount, 'user@example.test')).toEqual(VERIFIED)
  expect(await jwks()).not.toEqual(previous)
})
