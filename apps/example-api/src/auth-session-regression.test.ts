import { baSession } from '@kit/auth/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { TENANCY_PASSWORD } from './seed/tenancy-data'
import {
  type ApiEnv,
  createSeededDemoApi,
  loginCookie,
  sessionHeaders,
  signIn,
  TEST_ORIGIN,
} from './test/api-fixture'

const day = 24 * 60 * 60 * 1000

type D1 = ApiEnv['DB']

/**
 * Binding for one request: once a statement whose SQL matches `pattern` has run, `then`
 * runs against the original binding before the request continues.
 */
function afterStatement(db: D1, pattern: RegExp, then: (db: D1) => Promise<void>) {
  let done = false
  const statement = (target: object, sql: string): object =>
    new Proxy(target, {
      get(stmt, key) {
        const method = Reflect.get(stmt, key, stmt)
        if (typeof method !== 'function') return method
        if (key === 'bind') {
          return (...args: unknown[]) => statement(Reflect.apply(method, stmt, args), sql)
        }
        return async (...args: unknown[]) => {
          const result = await Reflect.apply(method, stmt, args)
          if (!done && pattern.test(sql)) {
            done = true
            await then(db)
          }
          return result
        }
      },
    })
  const wrapped = new Proxy(db, {
    get(target, key) {
      const method = Reflect.get(target, key, target)
      if (key === 'prepare') {
        return (sql: string) => statement(Reflect.apply(method, target, [sql]), sql)
      }
      return typeof method === 'function' ? method.bind(target) : method
    },
  })
  return {
    db: wrapped,
    get ran() {
      return done
    },
  }
}

async function generationOf(db: D1, email: string) {
  const row = await db
    .prepare('SELECT id, credential_generation AS generation FROM user WHERE email = ?')
    .bind(email)
    .first<{ id: string; generation: number }>()
  return row!
}

const postJson = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', Origin: TEST_ORIGIN },
  body: JSON.stringify(body),
})

const requestCookie = (response: Response) =>
  (response.headers.get('set-cookie') ?? '').split(';', 1)[0]!

// Generated per run: any value accepted by the password policy works.
const signUpPassword = `pw-${crypto.randomUUID()}`

describe('session HTTP regressions', () => {
  it('rejects missing, invalid, expired and deleted sessions on the next request', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: false, environment: 'test' },
    })
    const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const me = (value?: string) =>
      app.request('/api/me', { headers: value ? { cookie: value } : {} }, env)

    expect((await me()).status).toBe(401)
    expect((await me(`${cookie}invalid`)).status).toBe(401)
    expect((await me(cookie)).status).toBe(200)
    await db
      .update(baSession)
      .set({ expiresAt: new Date(Date.now() - day) })
      .where(eq(baSession.userId, 'user_staff'))
    expect((await me(cookie)).status).toBe(401)

    const fresh = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    expect((await me(fresh)).status).toBe(200)
    await db.delete(baSession).where(eq(baSession.userId, 'user_staff'))
    expect((await me(fresh)).status).toBe(401)
  })

  it('rejects a persisted session from an earlier credential generation', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: false, environment: 'test' },
    })
    const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const me = (value: string) => app.request('/api/me', { headers: sessionHeaders(value) }, env)
    const listSessions = () =>
      app.request('/api/auth/list-sessions', { headers: sessionHeaders(cookie) }, env)
    expect((await me(cookie)).status).toBe(200)
    expect((await listSessions()).status).toBe(200)

    await env.DB.prepare(
      'UPDATE user SET credential_generation = credential_generation + 1 WHERE id = ?',
    )
      .bind('user_staff')
      .run()
    expect(
      await db
        .select({ id: baSession.id })
        .from(baSession)
        .where(eq(baSession.userId, 'user_staff')),
    ).toHaveLength(1)

    expect((await me(cookie)).status).toBe(401)
    expect((await listSessions()).status).toBe(401)
    const fresh = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    expect((await me(fresh)).status).toBe(200)
  })

  it('refreshes through Better Auth HTTP with cookie attributes, then observes revocation', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { notes: false, environment: 'test' },
    })
    const { cookie, setCookie } = await signIn(app, env, {
      email: 'staff@kit.local',
      password: TENANCY_PASSWORD,
    })
    const name = cookie.split('=')[0]!
    expect(setCookie).toMatch(/httponly/i)
    expect(setCookie).toMatch(/samesite=lax/i)
    expect(setCookie).toMatch(/path=\//i)

    const oldExpiry = Date.now() + 5 * day
    await db
      .update(baSession)
      .set({
        updatedAt: new Date(Date.now() - 2 * day),
        expiresAt: new Date(oldExpiry),
      })
      .where(eq(baSession.userId, 'user_staff'))
    const refresh = await app.request(
      '/api/auth/get-session',
      { headers: sessionHeaders(cookie) },
      env,
    )
    expect(refresh.status).toBe(200)
    const body = (await refresh.json()) as { user: { id: string } }
    expect(body.user.id).toBe('user_staff')
    const rotated = refresh.headers.get('set-cookie') ?? ''
    expect(rotated).toContain(`${name}=`)
    expect(rotated).toMatch(/httponly/i)
    expect(rotated).toMatch(/samesite=lax/i)
    expect(rotated).toMatch(/path=\//i)
    const [session] = await db.select().from(baSession).where(eq(baSession.userId, 'user_staff'))
    expect(session!.expiresAt.getTime()).toBeGreaterThan(oldExpiry)

    const refreshedCookie = rotated.split(';', 1)[0]!
    expect(
      (await app.request('/api/me', { headers: sessionHeaders(refreshedCookie) }, env)).status,
    ).toBe(200)
    await db.delete(baSession).where(eq(baSession.userId, 'user_staff'))
    expect(
      (await app.request('/api/me', { headers: sessionHeaders(refreshedCookie) }, env)).status,
    ).toBe(401)
    const revoked = await app.request(
      '/api/auth/get-session',
      { headers: sessionHeaders(refreshedCookie) },
      env,
    )
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toBeNull()
  })

  it('stamps a sign-in session with the generation read before the password check', async () => {
    const { app, env } = await createSeededDemoApi({
      seed: { notes: false, environment: 'test' },
    })
    const email = 'staff@kit.local'
    const before = await generationOf(env.DB, email)
    // The user lookup that carries the credential account (and its password hash).
    const probe = afterStatement(env.DB, /from "account" "user_accounts"/, async (db) => {
      await db
        .prepare('UPDATE user SET credential_generation = credential_generation + 1 WHERE id = ?')
        .bind(before.id)
        .run()
    })
    const response = await app.request(
      '/api/auth/sign-in/email',
      postJson({ email, password: TENANCY_PASSWORD }),
      { ...env, DB: probe.db },
    )
    expect(probe.ran).toBe(true)
    expect((await generationOf(env.DB, email)).generation).toBe(before.generation + 1)

    // Sign-in itself answers with a cookie; that session never authenticates.
    expect(response.status).toBe(200)
    const cookie = requestCookie(response)
    expect(cookie).toBeTruthy()
    const session = await app.request(
      '/api/auth/get-session',
      { headers: sessionHeaders(cookie) },
      env,
    )
    expect(session.status).toBe(200)
    expect(await session.json()).toBeNull()
    expect((await app.request('/api/me', { headers: sessionHeaders(cookie) }, env)).status).toBe(
      401,
    )
    const stamps = (await env.DB.prepare(
      'SELECT credential_generation AS stamp FROM session WHERE user_id = ?',
    )
      .bind(before.id)
      .all()) as { results: { stamp: number }[] }
    expect(stamps.results).toEqual([{ stamp: before.generation }])

    const fresh = await loginCookie(app, env, email, TENANCY_PASSWORD)
    expect((await app.request('/api/me', { headers: sessionHeaders(fresh) }, env)).status).toBe(200)
  })

  it('returns the same generic failure for duplicate and invalid sign-up', async () => {
    const { app, env } = await createSeededDemoApi({
      env: { ALLOW_PUBLIC_SIGNUP: 'true' },
      seed: { notes: false, environment: 'test' },
    })
    const duplicate = await app.request(
      '/api/auth/sign-up/email',
      postJson({ email: 'staff@kit.local', password: signUpPassword, name: 'Existing User' }),
      env,
    )
    const invalid = await app.request(
      '/api/auth/sign-up/email',
      postJson({ email: 'new-signup@kit.local', password: 'short', name: 'New User' }),
      env,
    )
    for (const response of [duplicate, invalid]) {
      expect(response.status).toBe(400)
      expect(response.headers.get('set-cookie')).toBeNull()
      const body = (await response.json()) as {
        error: { code: string; message: string }
        requestId: string
      }
      expect(body).toStrictEqual({
        error: { code: 'VALIDATION_ERROR', message: 'Could not create the account' },
        requestId: expect.stringMatching(/^req_/),
      })
      expect(response.headers.get('x-request-id')).toBe(body.requestId)
    }
  })

  it('does not authenticate a sign-up whose credential changed before its session', async () => {
    const { app, env } = await createSeededDemoApi({
      env: { ALLOW_PUBLIC_SIGNUP: 'true' },
      seed: { notes: false, environment: 'test' },
    })
    const email = 'replaced-credential@kit.local'
    const probe = afterStatement(env.DB, /^insert into "account"/, async (db) => {
      const { id } = await generationOf(db, email)
      await db
        .prepare("UPDATE account SET password = ? WHERE user_id = ? AND provider_id = 'credential'")
        .bind(`other:${crypto.randomUUID()}`, id)
        .run()
    })
    const response = await app.request(
      '/api/auth/sign-up/email',
      postJson({ email, password: signUpPassword, name: 'New User' }),
      { ...env, DB: probe.db },
    )
    expect(probe.ran).toBe(true)
    const user = await generationOf(env.DB, email)
    expect(user.generation).toBeGreaterThan(0)

    // Session creation is refused; the app answers its generic sign-up failure.
    expect(response.status).toBe(400)
    expect(response.headers.get('set-cookie')).toBeNull()
    const live = await env.DB.prepare(
      'SELECT count(*) AS count FROM session WHERE user_id = ? AND credential_generation = ?',
    )
      .bind(user.id, user.generation)
      .first<{ count: number }>()
    expect(live?.count).toBe(0)
  })

  it('authenticates a plain sign-up session', async () => {
    const { app, env } = await createSeededDemoApi({
      env: { ALLOW_PUBLIC_SIGNUP: 'true' },
      seed: { notes: false, environment: 'test' },
    })
    const email = 'plain-sign-up@kit.local'
    const response = await app.request(
      '/api/auth/sign-up/email',
      postJson({ email, password: signUpPassword, name: 'New User' }),
      env,
    )
    expect(response.status).toBe(200)
    const cookie = requestCookie(response)
    expect(cookie).toBeTruthy()
    const session = await app.request(
      '/api/auth/get-session',
      { headers: sessionHeaders(cookie) },
      env,
    )
    const body = (await session.json()) as { user: { email: string } } | null
    expect(body?.user.email).toBe(email)
    expect((await app.request('/api/me', { headers: sessionHeaders(cookie) }, env)).status).toBe(
      200,
    )
    const user = await generationOf(env.DB, email)
    const live = await env.DB.prepare(
      'SELECT count(*) AS count FROM session WHERE user_id = ? AND credential_generation = ?',
    )
      .bind(user.id, user.generation)
      .first<{ count: number }>()
    expect(live?.count).toBe(1)
  })
})
