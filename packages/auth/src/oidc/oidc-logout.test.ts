import { createHash } from 'node:crypto'
import {
  getCurrentDBAdapterAsyncLocalStorage,
  queueAfterTransactionHook,
  runWithAdapter,
  runWithTransaction,
} from '@better-auth/core/context'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import type { DBAdapter } from 'better-auth'
import Database from 'better-sqlite3'
import { decodeJwt } from 'jose'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import { cookies, login, ORIGIN, PASSWORD, request } from './oidc-login-flow.fixture'
import { createOidcProvider, endOidcUserSessions, registerOidcClient } from './oidc-provider'
import { oidcMigrations, pkceFields } from './oidc-test.fixture'

const USER_ID = 'pagination-user'

function notifiedClients(delivery: ReturnType<typeof vi.fn>): string[] {
  return delivery.mock.calls.map(([url]) => {
    const href = String(url)
    return href.slice(href.lastIndexOf('/') + 1)
  })
}

function notifiedSessions(delivery: ReturnType<typeof vi.fn>) {
  return delivery.mock.calls.map(([, options]) => {
    const token = new URLSearchParams(options?.body as string).get('logout_token')
    return decodeJwt(token as string).sid
  })
}

function setup(
  options: {
    beforeDelete?: (sqlite: Database.Database) => void
    beforeQuery?: (sql: string) => void
  } = {},
) {
  const sqlite = new Database(':memory:')
  sqlite.pragma('foreign_keys = ON')
  onTestFinished(() => {
    vi.unstubAllGlobals()
    sqlite.close()
  })
  for (const migration of oidcMigrations(true)) {
    sqlite.exec(readKitSchemaSql(migration))
  }
  const now = Date.now()
  sqlite
    .prepare(
      'INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    )
    .run(USER_ID, 'Example User', 'pagination@example.test', now, now)
  const pending: Promise<unknown>[] = []
  const database = createSqliteD1(sqlite, {
    onBind(count) {
      if (count > 100) throw new Error(`D1 bind limit exceeded: ${count}`)
    },
  })
  const prepare = database.prepare
  let queryCount = 0
  let tokenPlanRows = 0
  database.prepare = (sql) => {
    queryCount++
    options.beforeQuery?.(sql)
    if (/delete\s+from\s+["`]?session["`]?/i.test(sql)) {
      options.beforeDelete?.(sqlite)
    }
    const statement = prepare(sql)
    const planningTokenSelect =
      /^\s*select\b/i.test(sql) &&
      /oauth_(?:access|refresh)_token/i.test(sql) &&
      !/\bcount\s*\(/i.test(sql)
    if (!planningTokenSelect) return statement
    const instrument = (bound: ReturnType<typeof statement.bind>) => ({
      ...bound,
      async all() {
        const result = (await bound.all()) as { results?: unknown[] }
        tokenPlanRows += result.results?.length ?? 0
        return result
      },
      async raw<T = unknown>() {
        const rows = await bound.raw<T>()
        tokenPlanRows += rows.length
        return rows
      },
      async first<T = unknown>() {
        const row = await Promise.resolve(bound.first<T>())
        if (row) tokenPlanRows += 1
        return row
      },
    })
    return {
      ...statement,
      bind(...values: unknown[]) {
        return instrument(statement.bind(...values))
      },
      async all() {
        return instrument(statement).all()
      },
      async raw<T = unknown>() {
        return instrument(statement).raw<T>()
      },
      async first<T = unknown>() {
        return instrument(statement).first<T>()
      },
    }
  }
  const auth = createBetterAuth({
    database,
    secret: 'test-better-auth-secret-xxxxxxxx32c!!',
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    allowPublicSignup: true,
    oidcProvider: createOidcProvider({
      loginPage: '/login',
      waitUntil: (promise) => pending.push(promise),
    }),
  })
  const delivery = vi.fn(
    async (_url: string | URL | Request, _options?: RequestInit) =>
      new Response(null, { status: 200 }),
  )
  vi.stubGlobal('fetch', delivery)
  const addSession = (id: string, age = 0) =>
    sqlite
      .prepare(
        `INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at, credential_generation)
         SELECT ?, ?, id, ?, ?, ?, credential_generation FROM "user" WHERE id = ?`,
      )
      .run(id, `token-${id}`, now + 3_600_000, now + age, now + age, USER_ID)
  const addClient = (
    id: string,
    opts: { disabled?: boolean; backchannelLogoutUri?: string | null } = {},
  ) =>
    sqlite
      .prepare(
        'INSERT INTO oauth_client (id, client_id, redirect_uris, backchannel_logout_uri, disabled) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        id,
        id,
        JSON.stringify(['https://client.example.test/callback']),
        opts.backchannelLogoutUri === null
          ? null
          : (opts.backchannelLogoutUri ?? `https://client.example.test/logout/${id}`),
        opts.disabled ? 1 : 0,
      )
  const addToken = (
    id: string,
    sessionId: string,
    clientId: string,
    opts: { revoked?: number | null; userId?: string } = {},
  ) =>
    sqlite
      .prepare(
        'INSERT INTO oauth_access_token (id, token, client_id, session_id, user_id, expires_at, created_at, scopes, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        createHash('sha256').update(`access-${id}`).digest('base64url'),
        clientId,
        sessionId,
        opts.userId ?? USER_ID,
        now + 3_600_000,
        now,
        JSON.stringify(['openid']),
        opts.revoked ?? null,
      )
  const addRefresh = (
    id: string,
    sessionId: string,
    clientId: string,
    opts: { scopes?: string[]; revoked?: number | null; userId?: string } = {},
  ) =>
    sqlite
      .prepare(
        'INSERT INTO oauth_refresh_token (id, token, client_id, session_id, user_id, expires_at, created_at, scopes, revoked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        id,
        createHash('sha256').update(`refresh-${id}`).digest('base64url'),
        clientId,
        sessionId,
        opts.userId ?? USER_ID,
        now + 3_600_000,
        now,
        JSON.stringify(opts.scopes ?? ['openid']),
        opts.revoked ?? null,
      )
  return {
    sqlite,
    database,
    auth,
    pending,
    delivery,
    addSession,
    addClient,
    addToken,
    addRefresh,
    now,
    queries: () => queryCount,
    tokenPlanRows: () => tokenPlanRows,
  }
}

it('deletes all sessions and notifies only the 25 most recent', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addToken } = setup()
  const sessionCountsAtDelivery: number[] = []
  delivery.mockImplementation(async () => {
    const row = sqlite.prepare('SELECT count(*) AS count FROM session').get() as { count: number }
    sessionCountsAtDelivery.push(row.count)
    return new Response(null, { status: 200 })
  })
  addClient('client')
  for (let i = 0; i < 101; i++) {
    addSession(`session-${i}`, i)
    addToken(`token-${i}`, `session-${i}`, 'client')
  }
  const userinfo = (i: number) =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth/oauth2/userinfo`, {
        headers: { authorization: `Bearer access-token-${i}` },
      }),
    )
  expect((await userinfo(0)).status).toBe(200)
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: true })
  await Promise.all(pending)
  expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 0 })
  expect(sqlite.prepare('SELECT count(*) AS count FROM oauth_access_token').get()).toEqual({
    count: 0,
  })
  for (let i = 0; i < 101; i++) expect((await userinfo(i)).status).toBe(401)
  expect(delivery).toHaveBeenCalledTimes(25)
  expect(sessionCountsAtDelivery).toEqual(Array(25).fill(0))
  expect(new Set(notifiedSessions(delivery))).toEqual(
    new Set(Array.from({ length: 25 }, (_, i) => `session-${i + 76}`)),
  )
})

it('uses the same bounded number of queries for 3 and 101 sessions including delivery', async () => {
  const counts: number[] = []
  for (const size of [3, 101]) {
    const { auth, pending, addSession, addClient, addToken, queries } = setup()
    addClient('client')
    for (let i = 0; i < size; i++) {
      addSession(`session-${i}`, i)
      addToken(`token-${i}`, `session-${i}`, 'client')
    }
    const result = await endOidcUserSessions(auth, USER_ID)
    await Promise.all(pending)
    expect(result.truncated).toBe(size > 25)
    counts.push(queries())
  }
  expect(counts[0]).toBeGreaterThan(0)
  expect(counts[0]).toBeLessThanOrEqual(10)
  expect(counts[0]).toBe(counts[1])
})

it('batches more than 100 clients without exceeding D1 bind limits', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addToken } = setup()
  addSession('shared')
  for (let i = 0; i < 101; i++) {
    addClient(`client-${i}`)
    addToken(`token-${i}`, 'shared', `client-${i}`)
  }
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)
  expect(delivery).toHaveBeenCalledTimes(101)
  expect(sqlite.prepare('SELECT count(*) AS count FROM oauth_access_token').get()).toEqual({
    count: 0,
  })
})

it('cascades a token minted between planning and deletion', async () => {
  let insertToken: (() => void) | undefined
  const beforeDelete = vi.fn(() => insertToken?.())
  const { sqlite, auth, pending, addSession, addClient, addToken } = setup({
    beforeDelete,
  })
  addSession('session')
  addClient('client')
  addToken('planned', 'session', 'client')
  addToken('late', 'session', 'client')
  const userinfo = () =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth/oauth2/userinfo`, {
        headers: { authorization: 'Bearer access-late' },
      }),
    )
  expect((await userinfo()).status).toBe(200)
  sqlite.prepare('DELETE FROM oauth_access_token WHERE id = ?').run('late')
  insertToken = () => addToken('late', 'session', 'client')
  await endOidcUserSessions(auth, USER_ID)
  expect(beforeDelete).toHaveBeenCalledTimes(1)
  await Promise.all(pending)
  expect(sqlite.prepare('SELECT count(*) AS count FROM oauth_access_token').get()).toEqual({
    count: 0,
  })
  expect((await userinfo()).status).toBe(401)
})

it.each(['session', 'oauth_access_token'])(
  'reports unknown coverage when %s planning fails, without leaking errors',
  async (table) => {
    const secret = 'sensitive-adapter-error'
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logs = vi.spyOn(console, 'log').mockImplementation(() => {})
    onTestFinished(() => {
      errors.mockRestore()
      warnings.mockRestore()
      logs.mockRestore()
    })
    let injected = false
    const { sqlite, auth, pending, delivery, addSession, addClient, addToken } = setup({
      beforeQuery: (sql) => {
        if (!injected && new RegExp(`\\bfrom\\s+["\`]?${table}["\`]?`, 'i').test(sql)) {
          injected = true
          throw new Error(secret)
        }
      },
    })
    addSession('session')
    addClient('client')
    addToken('token', 'session', 'client')

    expect(await endOidcUserSessions(auth, USER_ID)).toEqual({
      success: true,
      truncated: null,
      coverage: 'unknown',
    })
    await Promise.all(pending)
    expect(injected).toBe(true)
    expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 0 })
    expect(sqlite.prepare('SELECT count(*) AS count FROM oauth_access_token').get()).toEqual({
      count: 0,
    })
    expect(delivery).not.toHaveBeenCalled()
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('OIDC logout notification planning failed'),
    )
    expect(JSON.stringify([errors.mock.calls, warnings.mock.calls, logs.mock.calls])).not.toContain(
      secret,
    )
  },
)

it('leaves sessions and tokens intact and sends no notifications if deletion fails', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addToken } = setup()
  addSession('session')
  addClient('client')
  addToken('token', 'session', 'client')
  sqlite.exec(`CREATE TRIGGER reject_deletion BEFORE DELETE ON session
    BEGIN SELECT RAISE(ABORT, 'deletion failed'); END`)
  await expect(endOidcUserSessions(auth, USER_ID)).rejects.toThrow()
  await Promise.all(pending)
  expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 1 })
  expect(sqlite.prepare('SELECT count(*) AS count FROM oauth_access_token').get()).toEqual({
    count: 1,
  })
  expect(delivery).not.toHaveBeenCalled()
})

it('refuses an issued bearer at userinfo after logout', async () => {
  const { auth, pending } = setup()
  const signup = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        name: 'Bearer User',
        email: 'bearer@example.test',
        password: 'example-password-123',
      }),
    }),
  )
  expect(signup.status).toBe(200)
  const { user } = (await signup.json()) as { user: { id: string } }
  const cookie = cookies(signup)
  const redirectUri = 'https://client.example.test/callback'
  const client = await registerOidcClient(auth, {
    headers: new Headers({ cookie }),
    redirectUris: [redirectUri],
    firstParty: true,
    name: 'Bearer client',
  })
  if (!client.client_secret) throw new Error('Missing client secret')
  const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~'
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    ...(await pkceFields(verifier)),
    nonce: 'logout-test-nonce',
    state: 'logout-test-state',
  })
  const authorization = await auth.handler(
    new Request(`${ORIGIN}/api/auth/oauth2/authorize?${params}`, {
      headers: { cookie, accept: 'text/html' },
    }),
  )
  expect(authorization.status).toBe(302)
  const code = new URL(authorization.headers.get('location') ?? '', ORIGIN).searchParams.get('code')
  expect(code).toBeTruthy()
  const tokenResponse = await auth.handler(
    new Request(`${ORIGIN}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }),
  )
  expect(tokenResponse.status).toBe(200)
  const { access_token: bearer } = (await tokenResponse.json()) as { access_token: string }
  const userinfo = () =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth/oauth2/userinfo`, {
        headers: { authorization: `Bearer ${bearer}` },
      }),
    )
  expect((await userinfo()).status).toBe(200)

  await endOidcUserSessions(auth, user.id)
  await Promise.all(pending)

  expect((await userinfo()).status).toBe(401)
})

it('does not scale planning row volume with duplicate tokens per client', async () => {
  const { auth, pending, delivery, addSession, addClient, addToken, tokenPlanRows } = setup()
  addClient('alpha')
  addClient('beta')
  for (const session of ['s1', 's2', 's3']) {
    addSession(session)
    for (let i = 0; i < 200; i++) {
      addToken(`${session}-alpha-${i}`, session, 'alpha')
      addToken(`${session}-beta-${i}`, session, 'beta')
    }
  }
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)
  expect(new Set(notifiedClients(delivery))).toEqual(new Set(['alpha', 'beta']))
  // 3 sessions × 2 clients × 200 tokens = 1200 access rows. Distinct planning must
  // stay near the destination count, not the token count.
  expect(tokenPlanRows()).toBeLessThan(50)
  expect(tokenPlanRows()).toBeGreaterThan(0)
})

it('revokes only non-revoked refresh tokens without offline_access', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh, now } = setup()
  addSession('session')
  addClient('client')
  addRefresh('live', 'session', 'client')
  addRefresh('already', 'session', 'client', { revoked: now - 1_000 })
  addRefresh('offline', 'session', 'client', { scopes: ['openid', 'offline_access'] })
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['client'])
  const rows = sqlite
    .prepare('SELECT id, revoked IS NOT NULL AS is_revoked FROM oauth_refresh_token ORDER BY id')
    .all() as Array<{ id: string; is_revoked: 0 | 1 }>
  expect(rows).toEqual([
    { id: 'already', is_revoked: 1 },
    { id: 'live', is_revoked: 1 },
    { id: 'offline', is_revoked: 0 },
  ])
})

it('notifies a client that only has revoked tokens', async () => {
  const { auth, pending, delivery, addSession, addClient, addToken, addRefresh, now } = setup()
  addSession('session')
  addClient('ghost')
  addToken('access-revoked', 'session', 'ghost', { revoked: now - 1_000 })
  addRefresh('refresh-revoked', 'session', 'ghost', { revoked: now - 1_000 })
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['ghost'])
})

it('skips disabled clients and clients without backchannelLogoutUri', async () => {
  const { auth, pending, delivery, addSession, addClient, addToken } = setup()
  addSession('session')
  addClient('ok')
  addClient('disabled', { disabled: true })
  addClient('silent', { backchannelLogoutUri: null })
  addToken('t-ok', 'session', 'ok')
  addToken('t-disabled', 'session', 'disabled')
  addToken('t-silent', 'session', 'silent')
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['ok'])
})

it('reports unknown coverage when refresh planning fails', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => errors.mockRestore())
  let injected = false
  const { auth, pending, delivery, addSession, addClient, addRefresh } = setup({
    beforeQuery: (sql) => {
      if (!injected && /oauth_refresh_token/i.test(sql) && /select/i.test(sql)) {
        injected = true
        throw new Error('refresh-plan-failed')
      }
    },
  })
  addSession('session')
  addClient('client')
  addRefresh('refresh', 'session', 'client')
  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({
    success: true,
    truncated: null,
    coverage: 'unknown',
  })
  await Promise.all(pending)
  expect(injected).toBe(true)
  expect(delivery).not.toHaveBeenCalled()
})

it('never forwards notification-only IDs after a queued hook', async () => {
  const accessUpdates: string[] = []
  const { auth, pending, delivery, addSession, addClient, addRefresh } = setup({
    beforeQuery(sql) {
      if (/^\s*update\s+["`]?oauth_access_token\b/i.test(sql)) accessUpdates.push(sql)
    },
  })
  addSession('session')
  addClient('refresh-only')
  addRefresh('historical', 'session', 'refresh-only', { scopes: ['offline_access'] })
  // The public KitBetterAuth type omits Better Auth's in-process context.
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const { adapter } = await contextAuth.$context
  const writes = vi.spyOn(adapter, 'updateMany')
  await runWithTransaction(adapter, () => endOidcUserSessions(auth, USER_ID))
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['refresh-only'])
  expect(accessUpdates).toEqual([])
  expect(writes.mock.calls.map(([query]) => query.model)).not.toContain('oauthAccessToken')
})

it('revokes more than 100 refresh tokens when the D1 transaction queue drains', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup()
  addSession('session')
  addClient('client')
  for (let i = 0; i < 101; i++) addRefresh(`refresh-${i}`, 'session', 'client')
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const { adapter } = await contextAuth.$context
  const unrevoked = () =>
    sqlite.prepare('SELECT count(*) AS count FROM oauth_refresh_token WHERE revoked IS NULL').get()
  await runWithTransaction(adapter, async () => {
    expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
    expect(unrevoked()).toEqual({ count: 101 })
  })
  await Promise.all(pending)
  expect(unrevoked()).toEqual({ count: 0 })
  expect(notifiedClients(delivery)).toEqual(['client'])
})

// Queue shape as core runs it: a function carrying `run`, or a `{ run }` object, plus `handled`.
function queueShape(hooks: readonly unknown[]) {
  return hooks.map((hook) => {
    const entry = hook as { run?: unknown; handled?: unknown }
    return {
      callable: typeof hook === 'function',
      ownRun: entry.run === hook,
      run: typeof entry.run,
      handled: entry.handled,
    }
  })
}

// Queues a core after-commit hook with `onError` while the logout deletes the sessions.
function setupWithHandledHook(run: () => Promise<void>) {
  const onError = vi.fn(async (_error: unknown) => {})
  let queued: Promise<void> | undefined
  const db = setup({
    beforeDelete() {
      queued ??= queueAfterTransactionHook(run, { onError })
    },
  })
  db.addSession('session')
  db.addClient('client')
  db.addRefresh('refresh', 'session', 'client')
  return { ...db, onError, queued: () => queued }
}

it('rebinds core after-commit entries as { run } objects that keep handled', async () => {
  const probe = vi.fn(async () => {})
  const { sqlite, auth, pending, delivery, onError, queued } = setupWithHandledHook(probe)
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const { adapter } = await contextAuth.$context
  const storage = await getCurrentDBAdapterAsyncLocalStorage()
  let shape: unknown
  const failure = new Error('injected after-commit failure')
  await expect(
    runWithTransaction(adapter, async () => {
      await queueAfterTransactionHook(async () => {
        throw failure
      })
      await endOidcUserSessions(auth, USER_ID)
      shape = queueShape(storage.getStore()?.pendingHooks ?? [])
    }),
  ).rejects.toBe(failure)
  await queued()
  await Promise.all(pending)
  expect(shape).toEqual([
    { callable: true, ownRun: true, run: 'function', handled: false },
    { callable: false, ownRun: false, run: 'function', handled: true },
    { callable: false, ownRun: false, run: 'function', handled: false },
  ])
  // An unhandled failure skips the later unhandled logout entry; the handled entry still runs.
  expect(probe).toHaveBeenCalledOnce()
  expect(onError).not.toHaveBeenCalled()
  expect(delivery).not.toHaveBeenCalled()
  expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 0 })
  expect(sqlite.prepare('SELECT revoked FROM oauth_refresh_token').get()).toEqual({ revoked: null })
})

// Core copies up to 1.7.27 push plain functions and 1.7.28 pushes `{ run, handled }` objects into
// the shared after-commit store; the logout must rebind both shapes as it does core 1.7.30's.
it.each([
  ['a plain function (core 1.7.27 and earlier)', false, false],
  ['a plain function (core 1.7.27 and earlier)', false, true],
  ['a { run, handled } object (core 1.7.28)', true, false],
  ['a { run, handled } object (core 1.7.28)', true, true],
] as const)(
  'rebinds %s, handled=%s, after an earlier failure=%s',
  async (_shape, handled, fail) => {
    const storage = await getCurrentDBAdapterAsyncLocalStorage()
    const scopes: Array<{ adapter: boolean; transaction: boolean | undefined }> = []
    const run = async () => {
      const store = storage.getStore()
      scopes.push({
        adapter: store?.adapter !== undefined,
        transaction: store?.isTransactionActive,
      })
    }
    let pushed = false
    const db = setup({
      beforeDelete() {
        if (pushed) return
        pushed = true
        storage.getStore()?.pendingHooks.push(handled ? { run, handled } : run)
      },
    })
    db.addSession('session')
    db.addClient('client')
    db.addRefresh('refresh', 'session', 'client')
    const contextAuth = db.auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const { adapter } = await contextAuth.$context
    const failure = new Error('injected after-commit failure')
    let shape: unknown
    const transaction = runWithTransaction(adapter, async () => {
      if (fail) {
        await queueAfterTransactionHook(async () => {
          throw failure
        })
      }
      await endOidcUserSessions(db.auth, USER_ID)
      shape = queueShape(storage.getStore()?.pendingHooks ?? [])
    })
    if (fail) await expect(transaction).rejects.toBe(failure)
    else await transaction
    await Promise.all(db.pending)
    const rebound = { callable: false, ownRun: false, run: 'function' }
    expect(shape).toEqual([
      ...(fail ? [{ callable: true, ownRun: true, run: 'function', handled: false }] : []),
      { ...rebound, handled },
      { ...rebound, handled: false },
    ])
    // A rebound entry runs after commit on the logout's post-commit adapter, outside the transaction.
    expect(scopes).toEqual(fail && !handled ? [] : [{ adapter: true, transaction: false }])
    expect(notifiedClients(db.delivery)).toEqual(fail ? [] : ['client'])
  },
)

it("routes a rebound entry's failure to its onError and still drains the logout", async () => {
  const failure = new Error('injected handled failure')
  const { sqlite, auth, pending, delivery, onError, queued } = setupWithHandledHook(async () => {
    throw failure
  })
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const { adapter } = await contextAuth.$context
  await runWithTransaction(adapter, async () => {
    expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  })
  await queued()
  await Promise.all(pending)
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  expect(notifiedClients(delivery)).toEqual(['client'])
  expect(
    sqlite.prepare('SELECT revoked IS NOT NULL AS revoked FROM oauth_refresh_token').get(),
  ).toEqual({ revoked: 1 })
})

it.each([false, true])(
  'reports unknown coverage but preserves valid sibling sessions (forwarding=%s)',
  async (forwarding) => {
    const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup()
    addSession('malformed-session')
    addSession('valid-session')
    addClient('malformed-client')
    addClient('valid-client')
    addRefresh('malformed', 'malformed-session', 'malformed-client')
    addRefresh('valid', 'valid-session', 'valid-client')
    sqlite.prepare("UPDATE oauth_refresh_token SET scopes = '42' WHERE id = 'malformed'").run()
    const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const { adapter } = await contextAuth.$context
    const logout = () => endOidcUserSessions(auth, USER_ID)
    expect(await (forwarding ? runWithAdapter({ ...adapter }, logout) : logout())).toEqual({
      success: true,
      truncated: null,
      coverage: 'unknown',
    })
    await Promise.all(pending)
    expect(notifiedClients(delivery)).toEqual(['valid-client'])
    expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 0 })
    expect(
      sqlite
        .prepare('SELECT id, revoked IS NOT NULL AS revoked FROM oauth_refresh_token ORDER BY id')
        .all(),
    ).toEqual([
      { id: 'malformed', revoked: 0 },
      { id: 'valid', revoked: 1 },
    ])
  },
)

function withSqliteTransaction(sqlite: Database.Database, adapter: DBAdapter): DBAdapter {
  const transaction: DBAdapter['transaction'] = async (run) => {
    sqlite.exec('BEGIN')
    const assertActive = () => {
      if (!sqlite.inTransaction) throw new Error('Transaction adapter expired')
    }
    const scoped: DBAdapter = {
      ...adapter,
      async findMany<T>(query: Parameters<DBAdapter['findMany']>[0]) {
        assertActive()
        return adapter.findMany<T>(query)
      },
      create(query) {
        assertActive()
        return adapter.create(query)
      },
      updateMany(query) {
        assertActive()
        return adapter.updateMany(query)
      },
    }
    try {
      const result = await run(scoped)
      sqlite.exec('COMMIT')
      return result
    } catch (error) {
      sqlite.exec('ROLLBACK')
      throw error
    }
  }
  const { options } = adapter
  if (!options) throw new Error('Missing Better Auth adapter options')
  return {
    ...adapter,
    transaction,
    options: { ...options, adapterConfig: { ...options.adapterConfig, transaction } },
  }
}

it.each([false, true])(
  'skips deferred effects on an unregistered SQLite transaction (same owner=%s)',
  async (sameOwner) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errors.mockRestore())
    const outer = setup()
    const inner = setup()
    for (const db of [outer, inner]) {
      db.addSession('session')
      db.addClient('client')
      db.addRefresh('refresh', 'session', 'client')
    }
    const outerAuth = outer.auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const innerAuth = inner.auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const [{ adapter: outerAdapter }, { adapter: innerAdapter }] = await Promise.all([
      outerAuth.$context,
      innerAuth.$context,
    ])
    const result = await runWithAdapter(outerAdapter, () =>
      runWithTransaction(withSqliteTransaction(inner.sqlite, innerAdapter), () =>
        endOidcUserSessions(sameOwner ? inner.auth : outer.auth, USER_ID),
      ),
    )
    await Promise.all([...outer.pending, ...inner.pending])
    const query = 'SELECT session_id, revoked IS NOT NULL AS revoked FROM oauth_refresh_token'
    expect(outer.sqlite.prepare(query).get()).toEqual({ session_id: 'session', revoked: 0 })
    expect(inner.sqlite.prepare(query).get()).toEqual({ session_id: null, revoked: 0 })
    expect(outer.pending).toEqual([])
    expect(inner.pending).toEqual([])
    expect(result).toEqual({ success: true, truncated: null, coverage: 'unknown' })
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining(
        'OIDC deferred logout skipped: transaction adapter binding is unverified',
      ),
    )
  },
)

it('revokes on the transaction binding, not the restored outer adapter', async () => {
  const outer = setup()
  const inner = setup()
  for (const db of [outer, inner]) {
    db.addSession('session')
    db.addClient('client')
    db.addRefresh('refresh', 'session', 'client')
  }
  const outerAuth = outer.auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const innerAuth = inner.auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const [{ adapter: outerAdapter }, { adapter: innerAdapter }] = await Promise.all([
    outerAuth.$context,
    innerAuth.$context,
  ])
  await runWithAdapter(outerAdapter, () =>
    runWithTransaction(innerAdapter, () => endOidcUserSessions(inner.auth, USER_ID)),
  )
  await Promise.all(inner.pending)
  const query = 'SELECT session_id, revoked IS NOT NULL AS revoked FROM oauth_refresh_token'
  expect(inner.sqlite.prepare(query).get()).toEqual({ session_id: null, revoked: 1 })
  expect(outer.sqlite.prepare(query).get()).toEqual({ session_id: 'session', revoked: 0 })
  expect(notifiedClients(inner.delivery)).toEqual(['client'])
})

it('keeps attempting refresh revocation and notification after a chunk fails', async () => {
  let failedFirstUpdate = false
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup({
    beforeQuery(sql) {
      if (!failedFirstUpdate && /^\s*update\s+["`]?oauth_refresh_token\b/i.test(sql)) {
        failedFirstUpdate = true
        throw new Error('injected refresh update failure')
      }
    },
  })
  addSession('session')
  addClient('client')
  for (let i = 0; i < 101; i++) addRefresh(`refresh-${i}`, 'session', 'client')
  await endOidcUserSessions(auth, USER_ID)
  await Promise.all(pending)
  expect(failedFirstUpdate).toBe(true)
  expect(
    sqlite
      .prepare('SELECT count(*) AS count FROM oauth_refresh_token WHERE revoked IS NOT NULL')
      .get(),
  ).toEqual({ count: 21 })
  expect(notifiedClients(delivery)).toEqual(['client'])
})

it('does not run queued logout effects when the session deletion rolls back', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup()
  addSession('session')
  addClient('client')
  addRefresh('refresh', 'session', 'client')
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const { adapter } = await contextAuth.$context
  const transactional = withSqliteTransaction(sqlite, adapter)
  await expect(
    runWithTransaction(transactional, async () => {
      await endOidcUserSessions(auth, USER_ID)
      expect(sqlite.prepare('SELECT count(*) AS count FROM session').get()).toEqual({ count: 0 })
      throw new Error('abort logout')
    }),
  ).rejects.toThrow('abort logout')
  expect(pending).toEqual([])
  expect(delivery).not.toHaveBeenCalled()
  expect(sqlite.prepare('SELECT id FROM session').get()).toEqual({ id: 'session' })
  expect(sqlite.prepare('SELECT session_id, revoked FROM oauth_refresh_token').get()).toEqual({
    session_id: 'session',
    revoked: null,
  })
})

it('matches adapter scope decoding for legacy refresh rows', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup()
  addSession('session')
  addClient('client')
  addRefresh('quoted', 'session', 'client', { scopes: ['openid', 'legacy"offline_access'] })
  addRefresh('legacy', 'session', 'client')
  addRefresh('offline', 'session', 'client', { scopes: ['offline_access'] })
  sqlite
    .prepare('UPDATE oauth_refresh_token SET scopes = ? WHERE id = ?')
    .run('openid offline_access', 'legacy')
  await endOidcUserSessions(auth, USER_ID)
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['client'])
  expect(
    sqlite
      .prepare('SELECT id, revoked IS NOT NULL AS revoked FROM oauth_refresh_token ORDER BY id')
      .all(),
  ).toEqual([
    { id: 'legacy', revoked: 1 },
    { id: 'offline', revoked: 0 },
    { id: 'quoted', revoked: 1 },
  ])
})

it('preserves logout with a forwarding adapter without a D1 handle', async () => {
  const { sqlite, auth, pending, delivery, addSession, addClient, addRefresh } = setup()
  addSession('session')
  addClient('client')
  addRefresh('refresh', 'session', 'client')
  const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
  const ctx = await contextAuth.$context
  const { __kitOidcLogoutD1: _binding, ...wrapper } = ctx.adapter as DBAdapter & {
    __kitOidcLogoutD1?: unknown
  }
  ctx.adapter = wrapper
  expect(await runWithAdapter(wrapper, () => endOidcUserSessions(auth, USER_ID))).toEqual({
    success: true,
    truncated: false,
  })
  await Promise.all(pending)
  expect(notifiedClients(delivery)).toEqual(['client'])
  expect(
    sqlite.prepare('SELECT revoked IS NOT NULL AS revoked FROM oauth_refresh_token').get(),
  ).toEqual({
    revoked: 1,
  })
})

it('bounds returned refresh rows when most tokens are revoked', async () => {
  const { auth, pending, addSession, addClient, addRefresh, now, tokenPlanRows } = setup()
  addSession('session')
  addClient('client')
  for (let i = 0; i < 600; i++) addRefresh(`old-${i}`, 'session', 'client', { revoked: now })
  addRefresh('live', 'session', 'client')
  await endOidcUserSessions(auth, USER_ID)
  await Promise.all(pending)
  expect(tokenPlanRows()).toBeLessThan(10)
})

const OTHER_USER_ID = 'other-user'

function setupSelection(options: Parameters<typeof setup>[0] = {}) {
  const fixture = setup(options)
  const { sqlite, addSession, addClient, addToken, addRefresh, now } = fixture
  addClient('client')
  sqlite
    .prepare(
      'INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    )
    .run(OTHER_USER_ID, 'Other User', 'other@example.test', now, now)
  const signIn = (id: string, { age = 0, userId = USER_ID } = {}) => {
    addSession(id, age)
    sqlite.prepare('UPDATE session SET user_id = ? WHERE id = ?').run(userId, id)
    addToken(`access-${id}`, id, 'client', { userId })
    addRefresh(`refresh-${id}`, id, 'client', { userId })
  }
  const ids = (query: string) => sqlite.prepare(query).pluck().all() as string[]
  return {
    ...fixture,
    signIn,
    sessions: () => ids('SELECT id FROM session ORDER BY id'),
    accessSessions: () => ids('SELECT session_id FROM oauth_access_token ORDER BY session_id'),
    liveRefresh: () => ids('SELECT id FROM oauth_refresh_token WHERE revoked IS NULL ORDER BY id'),
  }
}

it('ends only the selected sessions of the user, around later sign-ins', async () => {
  let signInDuringLogout: (() => void) | undefined
  const { auth, pending, delivery, signIn, sessions, accessSessions, liveRefresh } = setupSelection(
    { beforeDelete: () => signInDuringLogout?.() },
  )
  signIn('captured-1')
  signIn('captured-2')
  signIn('unselected')
  signIn('foreign', { userId: OTHER_USER_ID })
  const selection = ['captured-1', 'captured-2', 'captured-1', 'already-ended', 'foreign']
  signIn('later', { age: 1_000 })
  signInDuringLogout = () => signIn('racing', { age: 2_000 })

  expect(await endOidcUserSessions(auth, USER_ID, selection)).toEqual({
    success: true,
    truncated: false,
  })
  await Promise.all(pending)
  signInDuringLogout = undefined
  signIn('after', { age: 3_000 })
  const kept = ['after', 'foreign', 'later', 'racing', 'unselected']
  expect(sessions()).toEqual(kept)
  expect(accessSessions()).toEqual(kept)
  expect(liveRefresh()).toEqual(kept.map((id) => `refresh-${id}`))
  expect(notifiedSessions(delivery).sort()).toEqual(['captured-1', 'captured-2'])

  // A retry of the same selection changes nothing more.
  expect(await endOidcUserSessions(auth, USER_ID, selection)).toEqual({
    success: true,
    truncated: false,
  })
  await Promise.all(pending)
  expect(sessions()).toEqual(kept)
  expect(delivery).toHaveBeenCalledTimes(2)

  // The default still ends every session of this user only.
  await endOidcUserSessions(auth, USER_ID)
  await Promise.all(pending)
  expect(sessions()).toEqual(['foreign'])
})

it.each([
  { name: 'empty', selection: [] },
  { name: 'stale', selection: ['already-ended'] },
  { name: 'foreign', selection: ['foreign'] },
  { name: 'SQL-like', selection: ["') OR 1=1 --", '"]'] },
])('ends no session for a selection that is $name', async ({ selection }) => {
  const { auth, pending, delivery, signIn, sessions, liveRefresh } = setupSelection()
  signIn('current')
  signIn('foreign', { userId: OTHER_USER_ID })
  expect(await endOidcUserSessions(auth, USER_ID, selection)).toEqual({
    success: true,
    truncated: false,
  })
  await Promise.all(pending)
  expect(sessions()).toEqual(['current', 'foreign'])
  expect(liveRefresh()).toEqual(['refresh-current', 'refresh-foreign'])
  expect(delivery).not.toHaveBeenCalled()
})

it.each([
  { selection: undefined },
  { selection: null },
  { selection: 'current' },
  { selection: {} },
  { selection: [undefined] },
  { selection: [''] },
  { selection: [1] },
  { selection: ['current', null] },
])('rejects the invalid selection $selection without ending any session', async ({ selection }) => {
  const { auth, pending, delivery, signIn, sessions } = setupSelection()
  signIn('current')
  await expect(
    endOidcUserSessions(auth, USER_ID, selection as unknown as string[]),
  ).rejects.toMatchObject({ status: 400 })
  expect(sessions()).toEqual(['current'])
  expect(pending).toEqual([])
  expect(delivery).not.toHaveBeenCalled()
})

it('rejects a misnamed selection field at the server endpoint without ending any session', async () => {
  const { auth, pending, delivery, signIn, sessions } = setupSelection()
  signIn('captured')
  signIn('later')
  // The public KitBetterAuth type omits this server-only method, but it exists at runtime.
  const { api } = auth as unknown as {
    api: { endOidcUserSessions: (input: { body: object }) => Promise<unknown> }
  }
  await expect(
    api.endOidcUserSessions({ body: { userId: USER_ID, sessionId: ['captured'] } }),
  ).rejects.toMatchObject({ status: 400 })
  expect(sessions()).toEqual(['captured', 'later'])
  expect(pending).toEqual([])
  expect(delivery).not.toHaveBeenCalled()
})

it('ends a selection beyond the D1 bind limit in one statement under one notification bound', async () => {
  let deletions = 0
  const { auth, pending, delivery, signIn, sessions } = setupSelection({
    beforeDelete: () => {
      deletions++
    },
  })
  const selection = Array.from({ length: 250 }, (_, i) => `captured-${i}`)
  for (const [age, id] of selection.entries()) signIn(id, { age })
  for (let i = 0; i < 30; i++) signIn(`later-${i}`, { age: 1_000 + i })
  expect(await endOidcUserSessions(auth, USER_ID, selection)).toEqual({
    success: true,
    truncated: true,
  })
  await Promise.all(pending)
  expect(deletions).toBe(1)
  expect(sessions()).toHaveLength(30)
  expect(sessions().every((id) => id.startsWith('later-'))).toBe(true)
  // The most recent selected sessions, not the user's more recent unselected ones.
  expect(new Set(notifiedSessions(delivery))).toEqual(new Set(selection.slice(-25)))
  expect(delivery).toHaveBeenCalledTimes(25)
})

it('does not report truncation for unselected sessions', async () => {
  const { auth, pending, delivery, signIn } = setupSelection()
  for (let i = 0; i < 30; i++) signIn(`session-${i}`, { age: i })
  expect(await endOidcUserSessions(auth, USER_ID, ['session-0'])).toEqual({
    success: true,
    truncated: false,
  })
  await Promise.all(pending)
  expect(notifiedSessions(delivery)).toEqual(['session-0'])
})

it.each(['session', 'oauth_access_token'])(
  'keeps the selection when %s planning fails and reports unknown coverage',
  async (table) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errors.mockRestore())
    let injected = false
    const { auth, pending, delivery, signIn, sessions, liveRefresh } = setupSelection({
      beforeQuery(sql) {
        if (
          !injected &&
          new RegExp(`^\\s*select\\b.*\\bfrom\\s+["\`]?${table}\\b`, 'is').test(sql)
        ) {
          injected = true
          throw new Error('injected planning failure')
        }
      },
    })
    signIn('captured')
    signIn('later')
    expect(await endOidcUserSessions(auth, USER_ID, ['captured'])).toEqual({
      success: true,
      truncated: null,
      coverage: 'unknown',
    })
    await Promise.all(pending)
    expect(injected).toBe(true)
    expect(sessions()).toEqual(['later'])
    expect(liveRefresh()).toContain('refresh-later')
    expect(delivery).not.toHaveBeenCalled()
  },
)

it.each(['registered', 'forwarding'])(
  'keeps the selection on a %s adapter and defers its effects to the commit',
  async (kind) => {
    const { auth, pending, delivery, signIn, sessions, liveRefresh } = setupSelection()
    signIn('captured')
    signIn('later')
    const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const { adapter } = await contextAuth.$context
    const logout = async () => {
      expect(await endOidcUserSessions(auth, USER_ID, ['captured'])).toEqual({
        success: true,
        truncated: false,
      })
    }
    if (kind === 'forwarding') await runWithAdapter({ ...adapter }, logout)
    else {
      await runWithTransaction(adapter, async () => {
        await logout()
        expect(liveRefresh()).toEqual(['refresh-captured', 'refresh-later'])
        expect(delivery).not.toHaveBeenCalled()
      })
    }
    await Promise.all(pending)
    expect(sessions()).toEqual(['later'])
    expect(liveRefresh()).toEqual(['refresh-later'])
    expect(notifiedSessions(delivery)).toEqual(['captured'])
  },
)

it.each([false, true])(
  'keeps the selection inside a SQLite transaction (rollback=%s)',
  async (rollback) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => errors.mockRestore())
    const { sqlite, auth, pending, delivery, signIn, sessions, liveRefresh } = setupSelection()
    signIn('captured')
    signIn('later')
    const contextAuth = auth as unknown as { $context: Promise<{ adapter: DBAdapter }> }
    const { adapter } = await contextAuth.$context
    const transaction = runWithTransaction(withSqliteTransaction(sqlite, adapter), async () => {
      expect(await endOidcUserSessions(auth, USER_ID, ['captured'])).toEqual({
        success: true,
        truncated: null,
        coverage: 'unknown',
      })
      expect(sessions()).toEqual(['later'])
      if (rollback) throw new Error('abort logout')
    })
    if (rollback) await expect(transaction).rejects.toThrow('abort logout')
    else await transaction
    expect(sessions()).toEqual(rollback ? ['captured', 'later'] : ['later'])
    expect(liveRefresh()).toEqual(['refresh-captured', 'refresh-later'])
    expect(pending).toEqual([])
    expect(delivery).not.toHaveBeenCalled()
  },
)

async function setupPasswordChange() {
  const fixture = setup()
  const { auth, sqlite, addClient, addToken, addRefresh } = fixture
  const signup = await request(auth, '/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({
      name: 'Example User',
      email: 'user@example.test',
      password: PASSWORD,
    }),
  })
  expect(signup.status).toBe(200)
  const { user } = (await signup.json()) as { user: { id: string } }
  const getSession = (cookie: string) =>
    request(auth, '/api/auth/get-session', { headers: { cookie } })
  const sessionId = async (cookie: string) => {
    const response = await getSession(cookie)
    expect(response.ok).toBe(true)
    const { session } = (await response.json()) as { session: { id: string } }
    return session.id
  }
  const keepCookie = cookies(signup)
  const keepId = await sessionId(keepCookie)
  const signIn = await login(auth)
  expect(signIn.status).toBe(200)
  const otherId = await sessionId(cookies(signIn))
  expect(otherId).not.toBe(keepId)

  addClient('client')
  for (const id of [keepId, otherId]) {
    addToken(`access-${id}`, id, 'client', { userId: user.id })
    addRefresh(`refresh-${id}`, id, 'client', { userId: user.id })
  }

  const generation = () =>
    sqlite
      .prepare<[string], number>('SELECT credential_generation FROM user WHERE id = ?')
      .pluck()
      .get(user.id)
  const password = () =>
    sqlite
      .prepare('SELECT password FROM account WHERE user_id = ? AND provider_id = ?')
      .pluck()
      .get(user.id, 'credential')
  const sessions = () =>
    sqlite.prepare('SELECT id FROM session WHERE user_id = ? ORDER BY id').pluck().all(user.id)
  const changePassword = (revokeOtherSessions?: boolean) =>
    request(auth, '/api/auth/change-password', {
      method: 'POST',
      headers: { cookie: keepCookie, 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        currentPassword: PASSWORD,
        newPassword: ['new', PASSWORD].join('-'),
        revokeOtherSessions,
      }),
    })
  return {
    ...fixture,
    userId: user.id,
    keepId,
    otherId,
    generation,
    password,
    sessions,
    changePassword,
    getKeptSession: () => getSession(keepCookie),
  }
}

it('keeps the initiating session and notifies the other session after the password change', async () => {
  const {
    generation,
    password,
    sessions,
    delivery,
    pending,
    changePassword,
    getKeptSession,
    keepId,
    otherId,
  } = await setupPasswordChange()
  const before = generation()
  const oldPassword = password()
  let atDelivery:
    | { generation: number | undefined; password: unknown; sessions: unknown[] }
    | undefined
  delivery.mockImplementation(async () => {
    atDelivery = { generation: generation(), password: password(), sessions: sessions() }
    return new Response(null, { status: 200 })
  })

  const response = await changePassword()
  expect(response.ok).toBe(true)
  await Promise.all(pending)

  expect(notifiedClients(delivery)).toEqual(['client'])
  expect(notifiedSessions(delivery)).toEqual([otherId])
  expect(password()).not.toBe(oldPassword)
  expect(atDelivery).toEqual({
    generation: Number(before) + 1,
    password: password(),
    sessions: [keepId],
  })
  expect(sessions()).toEqual([keepId])
  const kept = await getKeptSession()
  expect(kept.ok).toBe(true)
  expect(await kept.json()).toMatchObject({ session: { id: keepId } })
})

it.each([
  { mode: 'keeping the initiating session', revoke: false },
  { mode: 'replacing the initiating session', revoke: true },
])(
  'leaves sessions and notifications unchanged when a password change is refused while $mode',
  async ({ revoke }) => {
    const {
      sqlite,
      database,
      userId,
      generation,
      password,
      sessions,
      delivery,
      pending,
      changePassword,
      keepId,
      otherId,
    } = await setupPasswordChange()
    const before = generation()
    const oldPassword = password()
    const batch = database.batch
    vi.spyOn(database, 'batch').mockImplementationOnce(async (statements) => {
      sqlite
        .prepare('UPDATE user SET credential_generation = credential_generation + 1 WHERE id = ?')
        .run(userId)
      return batch(statements)
    })

    const response = await changePassword(revoke)
    expect(response.status).toBe(401)
    await Promise.all(pending)

    expect(generation()).toBe(Number(before) + 1)
    expect(password()).toBe(oldPassword)
    expect(sessions()).toEqual([keepId, otherId].sort())
    expect(delivery).not.toHaveBeenCalled()
  },
)

it.each([
  { mode: 'keeping the initiating session', revoke: false, statements: 3 },
  { mode: 'replacing the initiating session', revoke: true, statements: 2 },
])(
  'sends no logout and keeps sessions when the password write fails while $mode',
  async ({ revoke, statements }) => {
    const { database, password, sessions, delivery, pending, changePassword, keepId, otherId } =
      await setupPasswordChange()
    const oldPassword = password()
    const batch = vi.spyOn(database, 'batch').mockImplementationOnce(async () => {
      throw new Error('D1 unavailable')
    })

    const response = await changePassword(revoke)
    expect(response.ok).toBe(false)
    await Promise.all(pending)

    // The request's only batch is the guarded password write.
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0]?.[0]).toHaveLength(statements)
    expect(password()).toBe(oldPassword)
    expect(sessions()).toEqual([keepId, otherId].sort())
    expect(delivery).not.toHaveBeenCalled()
  },
)

it('replaces the initiating session and notifies both ended sessions after the password change', async () => {
  const { sessions, delivery, pending, changePassword, keepId, otherId } =
    await setupPasswordChange()

  const response = await changePassword(true)
  expect(response.ok).toBe(true)
  await Promise.all(pending)

  expect(notifiedSessions(delivery).sort()).toEqual([keepId, otherId].sort())
  const remaining = sessions()
  expect(remaining).toHaveLength(1)
  expect(remaining).not.toContain(keepId)
  expect(remaining).not.toContain(otherId)
})

it('ends sessions with an outdated credential stamp and notifies their client', async () => {
  const { auth, sqlite, pending, delivery, addSession, addClient, addToken, addRefresh } = setup()
  addClient('client')
  for (const id of ['first', 'second']) {
    addSession(id)
    addToken(`access-${id}`, id, 'client')
    addRefresh(`refresh-${id}`, id, 'client')
  }
  sqlite.prepare('UPDATE session SET credential_generation = -1 WHERE user_id = ?').run(USER_ID)

  expect(await endOidcUserSessions(auth, USER_ID)).toEqual({ success: true, truncated: false })
  await Promise.all(pending)

  expect(notifiedClients(delivery)).toEqual(['client', 'client'])
  expect(notifiedSessions(delivery).sort()).toEqual(['first', 'second'])
  expect(sqlite.prepare('SELECT id FROM session WHERE user_id = ?').all(USER_ID)).toEqual([])
})
