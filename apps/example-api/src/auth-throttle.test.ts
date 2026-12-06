import { generateKeyPairSync, sign } from 'node:crypto'
import { hashApiKey, isBaOrganizationRoute } from '@kit/auth'
import { createBetterAuth as createKitBetterAuth } from '@kit/auth/factory'
import {
  BA_EMAIL_BUDGET_PATHS,
  BA_GOOGLE_OAUTH_LIMIT,
  BA_SESSION_ENDING_PATHS,
  BA_THROTTLE_LIMIT,
  BA_THROTTLE_WINDOW_MS,
  isBaThrottleExempt,
} from '@kit/auth/repos/ba-throttle'
import { assertRateLimit } from '@kit/auth/repos/rate-limit'
import { baSession, baUser, rateLimitBuckets } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readEndpointMetadata } from '../../../packages/auth/src/test/endpoint-metadata'
import { createApp } from './app'
import { schema } from './db/schema'
import type { Env } from './env'
import * as betterAuthModule from './lib/better-auth'
import type { KitDb } from './lib/db-type'
import { seedDemoDatabase } from './seed/seed-db'
import { DEMO_EMAIL, DEMO_PASSWORD } from './services/auth'
import { hashFixtureCredential } from './test/fixture-credential'
import { createMemoryEnv, type EnvLike } from './test/memory-env'

const ORIGIN = 'http://localhost:5173'
const GOOGLE_CLIENT_ID = 'synthetic-google-client'
const GOOGLE_USER_EMAIL = 'person@example.test'

function googleFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const payload = `${encode({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' })}.${encode({
    iss: 'https://accounts.google.com',
    aud: GOOGLE_CLIENT_ID,
    iat: now,
    exp: now + 3600,
    sub: 'synthetic-google-subject',
    name: 'Synthetic User',
    email: GOOGLE_USER_EMAIL,
    email_verified: true,
    hd: 'example.test',
  })}`
  const token = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`
  const fetchGoogle = vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === 'https://oauth2.googleapis.com/token') {
      return Response.json({
        access_token: 'test',
        token_type: 'Bearer',
        expires_in: 3600,
        id_token: token,
      })
    }
    if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] })
    throw new Error(`Unexpected external request: ${url}`)
  })
  vi.stubGlobal('fetch', fetchGoogle)
  vi.spyOn(betterAuthModule, 'createBetterAuth').mockImplementation((env, baseURL) =>
    createKitBetterAuth({
      database: env.DB,
      secret: env.BETTER_AUTH_SECRET!,
      baseURL,
      trustedOrigins: [ORIGIN],
      allowLoopbackOrigins: true,
      useSecureCookies: false,
      allowPublicSignup: false,
      google: {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: env.BETTER_AUTH_SECRET!,
        allowedDomains: ['example.test'],
      },
    }),
  )
  return { token, fetchGoogle }
}

function responseCookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';', 1)[0])
    .join('; ')
}

// One minute into a fixed throttle window, independent of the wall clock.
const THROTTLE_TEST_NOW =
  Math.floor(Date.UTC(2026, 0, 1) / BA_THROTTLE_WINDOW_MS) * BA_THROTTLE_WINDOW_MS + 60_000

/** Secret, base URL and ENVIRONMENT come from `createMemoryEnv` defaults. */
const BA_OVERRIDES = {
  ALLOW_PUBLIC_SIGNUP: 'false',
  CORS_ORIGINS: ORIGIN,
  EMAIL_TRANSPORT: 'log',
}

/**
 * Better Auth endpoints whose body may name an e-mail but spend no e-mail budget, and why.
 * A new e-mail-bearing endpoint fails the enumeration until it is budgeted or listed here.
 */
const EMAIL_BODY_NOT_BUDGETED: Record<string, string> = {
  '/api/auth/sign-up/email': 'creates an account: no existing account budget to protect',
  '/api/auth/change-email': 'needs a session, so the session bucket binds; e-mail change is off',
  '/api/auth/update-user': 'needs a session, so the session bucket binds; it refuses an email key',
  '/api/auth/update-session': 'needs a session, so the session bucket binds',
}

/** Endpoints that name a sign-out or a revocation but still spend the session bucket, and why. */
const REVOKING_NOT_SESSION_ENDING: Record<string, string> = {
  '/api/auth/change-password': 'checks the current password first; revocation is an option of it',
}

type Endpoint = { path: string; methods: string[]; body: unknown }

/** Routed Better Auth endpoints, read off the instance (`auth.api`), never a hand list. */
function endpoints(env: EnvLike): Endpoint[] {
  // EnvLike is the in-memory stand-in for the Worker Env this factory reads.
  const workerEnv = env as unknown as Env
  const auth = betterAuthModule.createBetterAuth(workerEnv, 'http://localhost:8787')
  const out: Endpoint[] = []
  for (const value of Object.values<unknown>(auth.api)) {
    const endpoint = readEndpointMetadata(value)
    if (
      !endpoint ||
      typeof endpoint.path !== 'string' ||
      typeof endpoint.options !== 'object' ||
      endpoint.options === null
    )
      continue
    const methods = (Array.isArray(endpoint.method) ? endpoint.method : [endpoint.method]).filter(
      (m): m is string => typeof m === 'string',
    )
    out.push({ path: endpoint.path, methods, body: endpoint.body })
  }
  return out
}

/** Body fields a schema kind is read through: wrappers, intersections and pipe inputs. */
const WRAPPER_FIELDS: Record<string, true> = { innerType: true, left: true, right: true, in: true }

type BodyKeys = { keys: string[]; opaque: boolean }

/**
 * Top-level keys of a zod body schema, read through optional, intersection, union and pipe.
 * `opaque` when a part has no fixed keys (a record, or a kind this walker does not read).
 */
function bodyKeys(schema: unknown): BodyKeys {
  if (schema === undefined) return { keys: [], opaque: false }
  if (typeof schema !== 'object' || schema === null) return { keys: [], opaque: true }
  if ('shape' in schema && typeof schema.shape === 'object' && schema.shape !== null) {
    return { keys: Object.keys(schema.shape), opaque: false }
  }
  const def = 'def' in schema && typeof schema.def === 'object' ? schema.def : null
  if (def === null) return { keys: [], opaque: true }
  const parts = Object.entries(def)
    .filter(([field]) => WRAPPER_FIELDS[field] === true)
    .map(([, part]) => part)
  if ('options' in def && Array.isArray(def.options)) parts.push(...def.options)
  if (parts.length === 0) return { keys: [], opaque: true }
  const read = parts.map(bodyKeys)
  return { keys: read.flatMap((r) => r.keys), opaque: read.some((r) => r.opaque) }
}

async function bucketCounts(db: KitDb): Promise<Record<string, number>> {
  const rows = await db.select().from(rateLimitBuckets)
  return Object.fromEntries(rows.map((r) => [r.bucketKey, r.count]))
}

function setup() {
  const app = createApp()
  const env = createMemoryEnv(BA_OVERRIDES)
  const db = createDb(env.DB as unknown as D1Database, schema)
  return { app, env, db }
}

function post(path: string, ip: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    Origin: ORIGIN,
    'cf-connecting-ip': ip,
  }
  if (cookie) headers.cookie = cookie
  return { url: `/api/auth${path}`, init: { method: 'POST', headers, body: JSON.stringify(body) } }
}

type Outcome = 'denied' | 'exempt' | 'throttled'

async function expectOutcome(res: Response, outcome: Outcome, where: string): Promise<void> {
  if (outcome === 'denied') {
    expect(res.status, where).toBe(404)
    return
  }
  if (outcome === 'exempt') {
    expect(res.status, where).not.toBe(429)
    return
  }
  expect(res.status, where).toBe(429)
  const body = (await res.json()) as { error: { code: string } }
  expect(body.error.code, where).toBe('RATE_LIMITED')
}

describe('Better Auth throttle — deny by default (Roxabi/roxabi-boilerplate-cf#394)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('a full address bucket 429s ordinary endpoint probes but not the two session reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)

    const { app, env, db } = setup()
    const ip = '198.51.100.7'
    const all = endpoints(env)
    const routes = all.flatMap((e) => e.methods.map((m) => `${m} ${e.path}`))
    expect(routes).toContain('POST /verify-password')
    expect(routes).toContain('POST /sign-in/magic-link')
    expect(routes).toContain('GET /get-session')

    for (let i = 0; i < BA_THROTTLE_LIMIT; i++) {
      await assertRateLimit(db, `ba-auth:${ip}`, BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS)
    }
    const cases = all.flatMap((e) =>
      e.methods.map((method) => {
        const pathname = `/api/auth${e.path.replace(/:[^/]+/g, 'x')}`
        let outcome: Outcome = 'throttled'
        if (e.path.startsWith('/organization/')) outcome = 'denied'
        else if (isBaThrottleExempt(method, pathname)) outcome = 'exempt'
        return { method, pathname, outcome }
      }),
    )
    for (const { method, pathname, outcome } of cases) {
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const headers: Record<string, string> = { Origin: ORIGIN, 'cf-connecting-ip': ip }
      if (hasBody) headers['content-type'] = 'application/json'
      const init = { method, headers, body: hasBody ? '{}' : undefined }
      await expectOutcome(await app.request(pathname, init, env), outcome, `${method} ${pathname}`)
    }
    expect(cases.filter((c) => c.outcome === 'exempt')).toHaveLength(2)
    // Denied and exempt requests spent nothing; every throttled one spent exactly once.
    const throttled = cases.filter((c) => c.outcome === 'throttled').length
    expect((await bucketCounts(db))[`ba-auth:${ip}`]).toBe(BA_THROTTLE_LIMIT + throttled)
  })

  it('lets the Google GET reach Better Auth with a full address bucket, then caps its own bucket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)

    const { app, env, db } = setup()
    const ip = '198.51.100.7'
    const path = '/api/auth/callback/google'
    const init = { headers: { 'cf-connecting-ip': ip } }
    for (let i = 0; i < BA_THROTTLE_LIMIT; i++) {
      await assertRateLimit(db, `ba-auth:${ip}`, BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS)
    }
    const admitted = await app.request(path, init, env)
    expect(admitted.status).toBe(302)
    expect(new URL(admitted.headers.get('location')!).searchParams.get('error')).toBe(
      'state_not_found',
    )
    expect(await bucketCounts(db)).toEqual({
      [`ba-auth:${ip}`]: BA_THROTTLE_LIMIT,
      [`ba-auth-callback:${ip}`]: 1,
    })

    for (let i = 1; i < BA_GOOGLE_OAUTH_LIMIT; i++) {
      await assertRateLimit(
        db,
        `ba-auth-callback:${ip}`,
        BA_GOOGLE_OAUTH_LIMIT,
        BA_THROTTLE_WINDOW_MS,
      )
    }
    await expectOutcome(await app.request(path, init, env), 'throttled', path)
    expect(await bucketCounts(db)).toEqual({
      [`ba-auth:${ip}`]: BA_THROTTLE_LIMIT,
      [`ba-auth-callback:${ip}`]: BA_GOOGLE_OAUTH_LIMIT + 1,
    })
  })

  it('admits 40 real Google starts and callbacks independently of a full address budget', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)
    expect(BA_GOOGLE_OAUTH_LIMIT).toBe(40)
    const { fetchGoogle } = googleFixture()
    const { app, env, db } = setup()
    const ip = '198.51.100.8'
    await db.insert(baUser).values({
      id: 'synthetic-google-user',
      name: 'Synthetic User',
      email: GOOGLE_USER_EMAIL,
      emailVerified: true,
    })
    for (let i = 0; i < BA_THROTTLE_LIMIT; i++) {
      await assertRateLimit(db, `ba-auth:${ip}`, BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS)
    }

    for (let i = 0; i < BA_GOOGLE_OAUTH_LIMIT; i++) {
      const start = post('/sign-in/social', ip, {
        provider: 'google',
        callbackURL: `${ORIGIN}/done`,
      })
      const before = fetchGoogle.mock.calls.length
      const started = await app.request(start.url, start.init, env)
      expect(started.status, `start ${i + 1}`).toBe(200)
      expect(fetchGoogle).toHaveBeenCalledTimes(before)
      expect(responseCookies(started)).not.toContain('kit_session=')
      const { url } = (await started.json()) as { url: string }
      const authorization = new URL(url)
      expect(authorization.origin).toBe('https://accounts.google.com')
      const state = authorization.searchParams.get('state')
      expect(state).toBeTruthy()
      const query = new URLSearchParams({ code: 'synthetic-code', state: state! })
      const callback = await app.request(
        `/api/auth/callback/google?${query}`,
        { headers: { 'cf-connecting-ip': ip, cookie: responseCookies(started) } },
        env,
      )
      expect(callback.status, `callback ${i + 1}`).toBe(302)
      expect(callback.headers.get('location'), `callback ${i + 1}`).toBe(`${ORIGIN}/done`)
      expect(responseCookies(callback), `callback ${i + 1}`).toContain('kit_session=')
    }
    expect(
      await db.select().from(baSession).where(eq(baSession.userId, 'synthetic-google-user')),
    ).toHaveLength(BA_GOOGLE_OAUTH_LIMIT)
    expect(await bucketCounts(db)).toEqual({
      [`ba-auth:${ip}`]: BA_THROTTLE_LIMIT,
      [`ba-auth-start:${ip}`]: BA_GOOGLE_OAUTH_LIMIT,
      [`ba-auth-callback:${ip}`]: BA_GOOGLE_OAUTH_LIMIT,
    })
    const extraStart = post('/sign-in/social', ip, { provider: 'google' })
    await expectOutcome(
      await app.request(extraStart.url, extraStart.init, env),
      'throttled',
      'start 41',
    )
    await expectOutcome(
      await app.request('/api/auth/callback/google', { headers: { 'cf-connecting-ip': ip } }, env),
      'throttled',
      'callback 41',
    )
    const ordinary = post('/sign-in/social', ip, { provider: 'unsupported' })
    await expectOutcome(await app.request(ordinary.url, ordinary.init, env), 'throttled', 'address')
    expect(await bucketCounts(db)).toEqual({
      [`ba-auth:${ip}`]: BA_THROTTLE_LIMIT + 1,
      [`ba-auth-start:${ip}`]: BA_GOOGLE_OAUTH_LIMIT + 1,
      [`ba-auth-callback:${ip}`]: BA_GOOGLE_OAUTH_LIMIT + 1,
    })
  }, 30_000)

  it('refunds only successful password address charges, not the email budget or failures', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)
    const { app, env, db } = setup()
    await seedDemoDatabase(db, { notes: false, environment: 'test' }, hashFixtureCredential)
    const ip = '198.51.100.9'
    const emailKey = `ba-auth-email:${await hashApiKey(DEMO_EMAIL.toLowerCase())}`
    for (let i = 1; i <= 3; i++) {
      const request = post('/sign-in/email', ip, { email: DEMO_EMAIL, password: DEMO_PASSWORD })
      const response = await app.request(request.url, request.init, env)
      expect(response.status).toBe(200)
      expect(responseCookies(response)).toContain('kit_session=')
      const counts = await bucketCounts(db)
      expect(counts[`ba-auth:${ip}`] ?? 0).toBe(0)
      expect(counts[emailKey]).toBe(i)
    }
    const wrong = post('/sign-in/email', ip, { email: DEMO_EMAIL, password: 'x' })
    const response = await app.request(wrong.url, wrong.init, env)
    expect(response.status).not.toBe(200)
    expect(responseCookies(response)).not.toContain('kit_session=')
    const counts = await bucketCounts(db)
    expect(counts[`ba-auth:${ip}`]).toBe(1)
    expect(counts[emailKey]).toBe(4)
  })

  it('keeps the address charge for a session-issuing public email signup', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)
    const app = createApp()
    const env = createMemoryEnv({ ...BA_OVERRIDES, ALLOW_PUBLIC_SIGNUP: 'true' })
    const db = createDb(env.DB as unknown as D1Database, schema)
    const ip = '198.51.100.10'
    const request = post('/sign-up/email', ip, {
      email: 'new-user@example.test',
      password: DEMO_PASSWORD,
      name: 'New User',
    })
    const response = await app.request(request.url, request.init, env)
    expect(response.status).toBe(200)
    expect(responseCookies(response)).toContain('kit_session=')
    expect(await bucketCounts(db)).toEqual({ [`ba-auth:${ip}`]: 1 })
  })

  it('charges direct idToken, unsupported provider and link-social to the address bucket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)
    const { token, fetchGoogle } = googleFixture()
    const { app, env, db } = setup()
    const ip = '198.51.100.11'
    const requests = [
      post('/sign-in/social', ip, { provider: 'google', idToken: { token } }),
      post('/sign-in/social', ip, { provider: 'unsupported' }),
      post('/link-social', ip, { provider: 'google' }),
    ]
    for (const [index, request] of requests.entries()) {
      const response = await app.request(request.url, request.init, env)
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).not.toBe(429)
      expect(await bucketCounts(db)).toEqual({ [`ba-auth:${ip}`]: index + 1 })
    }
    expect(fetchGoogle).not.toHaveBeenCalled()
    expect(await db.select().from(baSession)).toEqual([])
  })

  it('every endpoint whose body may name an e-mail spends the e-mail budget, or says why not', () => {
    const named = endpoints(createMemoryEnv(BA_OVERRIDES))
      .filter((e) => {
        const body = bodyKeys(e.body)
        return body.opaque || body.keys.some((k) => /email/i.test(k))
      })
      .map((e) => `/api/auth${e.path}`)
    // Both lists name only endpoints the walk finds: a stale entry, or a walk that stops reading
    // a body, fails here.
    expect(named).toEqual(expect.arrayContaining(Object.keys(BA_EMAIL_BUDGET_PATHS)))
    expect(named).toEqual(expect.arrayContaining(Object.keys(EMAIL_BODY_NOT_BUDGETED)))
    for (const path of named) {
      const covered =
        BA_EMAIL_BUDGET_PATHS[path] === true ||
        isBaOrganizationRoute(path) ||
        EMAIL_BODY_NOT_BUDGETED[path] !== undefined
      expect(covered, path).toBe(true)
    }
  })

  it('every endpoint that names a sign-out or a revocation skips the session bucket, or says why not', () => {
    const revoking = endpoints(createMemoryEnv(BA_OVERRIDES))
      .filter(
        (e) =>
          /sign-out|revoke/i.test(e.path) || bodyKeys(e.body).keys.some((k) => /revoke/i.test(k)),
      )
      .map((e) => `/api/auth${e.path}`)
    expect(revoking).toEqual(expect.arrayContaining(Object.keys(BA_SESSION_ENDING_PATHS)))
    expect(revoking).toEqual(expect.arrayContaining(Object.keys(REVOKING_NOT_SESSION_ENDING)))
    for (const path of revoking) {
      const covered =
        BA_SESSION_ENDING_PATHS[path] === true || REVOKING_NOT_SESSION_ENDING[path] !== undefined
      expect(covered, path).toBe(true)
    }
  })

  it('every Better Auth organization route answers the kit 404 and spends nothing', async () => {
    const { app, env, db } = setup()
    await seedDemoDatabase(db, { notes: false, environment: 'test' }, hashFixtureCredential)
    const signIn = post('/sign-in/email', '203.0.113.210', {
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
    })
    const cookie = (await app.request(signIn.url, signIn.init, env)).headers
      .get('set-cookie')
      ?.split(';')[0]
    expect(cookie).toBeTruthy()
    await db.delete(rateLimitBuckets)

    const org = endpoints(env).filter((e) => e.path.startsWith('/organization/'))
    // A verb list missed `set-active` and every read: the walk must see them.
    expect(org.map((e) => e.path)).toEqual(
      expect.arrayContaining([
        '/organization/create',
        '/organization/invite-member',
        '/organization/set-active',
        '/organization/list',
      ]),
    )
    const variants = [
      '/api/auth/ORGANIZATION/set-active',
      '/api/auth//organization/set-active',
      '/api/auth/organization',
    ]
    const targets = [
      ...org.flatMap((e) =>
        e.methods.map((method) => ({
          method,
          pathname: `/api/auth${e.path.replace(/:[^/]+/g, 'x')}`,
        })),
      ),
      ...variants.map((pathname) => ({ method: 'POST', pathname })),
    ]
    for (const { method, pathname } of targets) {
      const hasBody = method !== 'GET' && method !== 'HEAD'
      const headers: Record<string, string> = {
        Origin: ORIGIN,
        'cf-connecting-ip': '203.0.113.210',
        cookie: cookie!,
      }
      if (hasBody) headers['content-type'] = 'application/json'
      const res = await app.request(
        pathname,
        { method, headers, body: hasBody ? '{}' : undefined },
        env,
      )
      expect(res.status, `${method} ${pathname}`).toBe(404)
      const body = (await res.json()) as { error: { code: string } }
      expect(body.error.code, `${method} ${pathname}`).toBe('NOT_FOUND')
    }
    expect(await bucketCounts(db)).toEqual({})
  })

  it('one session from 21 addresses gets 429 on /verify-password, with Retry-After', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)

    const { app, env, db } = setup()
    await seedDemoDatabase(db, { notes: false, environment: 'test' }, hashFixtureCredential)
    const signIn = post('/sign-in/email', '203.0.113.200', {
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
    })
    const signed = await app.request(signIn.url, signIn.init, env)
    expect(signed.status).toBe(200)
    const cookie = signed.headers.get('set-cookie')?.split(';')[0]
    expect(cookie).toBeTruthy()

    const statuses: number[] = []
    let last: Response | undefined
    for (let n = 1; n <= BA_THROTTLE_LIMIT + 1; n++) {
      // Validation failures still spend the session budget before reaching Better Auth.
      const body = n === 1 || n === BA_THROTTLE_LIMIT + 1 ? { password: DEMO_PASSWORD } : {}
      const r = post('/verify-password', `198.51.100.${n}`, body, cookie)
      last = await app.request(r.url, r.init, env)
      statuses.push(last.status)
    }
    expect(statuses).toEqual([200, ...Array(BA_THROTTLE_LIMIT - 1).fill(400), 429])
    expect(last?.status).toBe(429)
    const body = (await last?.json()) as { error: { code: string } }
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(last?.headers.get('retry-after')).toBe('840')

    const [user] = await db.select().from(baUser).where(eq(baUser.email, DEMO_EMAIL))
    const [session] = await db.select().from(baSession).where(eq(baSession.userId, user!.id))
    const counts = await bucketCounts(db)
    expect(counts[`ba-auth-session:${session!.id}`]).toBe(BA_THROTTLE_LIMIT + 1)
    expect(counts['ba-auth:198.51.100.21']).toBe(1)
  })

  it("the throttle's session lookup leaves the refresh, and its cookie, to Better Auth", async () => {
    const { app, env, db } = setup()
    await seedDemoDatabase(db, { notes: false, environment: 'test' }, hashFixtureCredential)
    const signIn = post('/sign-in/email', '203.0.113.201', {
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
    })
    const signed = await app.request(signIn.url, signIn.init, env)
    const cookie = signed.headers.get('set-cookie')?.split(';')[0] ?? ''
    const cookieName = cookie.split('=')[0]
    expect(cookieName).toBeTruthy()
    // Better Auth refreshes a session within `expiresIn - updateAge` (7 d - 1 d) of its expiry.
    const day = 24 * 60 * 60 * 1000
    await db.update(baSession).set({ expiresAt: new Date(Date.now() + 5 * day) })

    const res = await app.request(
      '/api/auth/list-sessions',
      { headers: { Origin: ORIGIN, 'cf-connecting-ip': '203.0.113.201', cookie } },
      env,
    )
    expect(res.status).toBe(200)
    // A refreshing lookup in the throttle would extend the row first and drop its cookie:
    // Better Auth would then see a fresh session and send none.
    expect(res.headers.get('set-cookie')).toContain(`${cookieName}=`)
    const [session] = await db.select().from(baSession)
    expect(session!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * day)
  })

  it('one e-mail budget across sign-in, magic link and reset, from rotating addresses', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(THROTTLE_TEST_NOW)

    const { app, env, db } = setup()
    await seedDemoDatabase(db, { notes: false, environment: 'test' }, hashFixtureCredential)
    const victim = DEMO_EMAIL
    const sends = [
      (ip: string) => post('/sign-in/email', ip, { email: victim, password: 'x' }),
      (ip: string) => post('/sign-in/magic-link', ip, { email: victim.toUpperCase() }),
      (ip: string) =>
        post('/request-password-reset', ip, { email: victim, redirectTo: `${ORIGIN}/reset` }),
    ]
    for (let n = 1; n <= BA_THROTTLE_LIMIT; n++) {
      const r = sends[n % sends.length]!(`198.51.100.${n}`)
      const res = await app.request(r.url, r.init, env)
      expect(res.status, `attempt ${n}`).not.toBe(429)
    }
    const last = post('/sign-in/email', '198.51.100.99', { email: victim, password: 'x' })
    const blocked = await app.request(last.url, last.init, env)
    expect(blocked.status).toBe(429)

    const other = post('/sign-in/email', '198.51.100.100', {
      email: 'someone-else@example.com',
      password: 'x',
    })
    expect((await app.request(other.url, other.init, env)).status).not.toBe(429)
  })
})
