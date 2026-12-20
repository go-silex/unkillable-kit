import { countD1RoundTrips, createSqliteD1 } from '@kit/db/testing'
import type * as BetterAuthApi from 'better-auth/api'
import type * as BetterAuth from 'better-auth/minimal'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import { betterAuthDrizzleSchema } from '../better-auth-schema'
import { createSessionAccountGuard, InactiveSessionError } from './better-auth-session-guard'

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }))

vi.mock('better-auth/minimal', async (importOriginal) => ({
  ...(await importOriginal<typeof BetterAuth>()),
  betterAuth: () => ({ api: { getSession }, handler: vi.fn(), fetch: vi.fn() }),
}))

vi.mock('better-auth/api', async (importOriginal) => ({
  ...(await importOriginal<typeof BetterAuthApi>()),
  createAuthMiddleware: (callback: unknown) => callback,
}))

const user = sqliteTable('guard_custom_user', {
  id: text('id').primaryKey(),
  disabled: integer('disabled', { mode: 'boolean' }).notNull(),
  credentialGeneration: integer('credential_generation').notNull(),
}) as unknown as typeof betterAuthDrizzleSchema.user
const session = sqliteTable('guard_custom_session', {
  id: text('id').primaryKey(),
  token: text('token').notNull(),
  userId: text('user_id').notNull(),
  credentialGeneration: integer('credential_generation').notNull(),
}) as unknown as typeof betterAuthDrizzleSchema.session
const schema = { ...betterAuthDrizzleSchema, user, session }

/** Fixture DDL for the custom tables only; the default Better Auth tables do not exist here. */
const customTables = [
  'CREATE TABLE guard_custom_user (id TEXT PRIMARY KEY, disabled INTEGER NOT NULL, credential_generation INTEGER NOT NULL)',
  'CREATE TABLE guard_custom_session (id TEXT PRIMARY KEY, token TEXT NOT NULL, user_id TEXT NOT NULL, credential_generation INTEGER NOT NULL)',
]

type GuardContext = { path?: string; body?: Record<string, unknown> }
type Store = {
  user(id: string, options?: { disabled?: boolean; generation?: number }): void
  session(id: string, sessionToken: string, userId: string, stamp?: number): void
}

/** A guard reading any table but the supplied custom ones fails instead of allowing or denying. */
function setup(token?: string) {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  for (const ddl of customTables) sqlite.exec(ddl)
  const insertUser = sqlite.prepare('INSERT INTO guard_custom_user VALUES (?, ?, ?)')
  const insertSession = sqlite.prepare('INSERT INTO guard_custom_session VALUES (?, ?, ?, ?)')
  const store: Store = {
    user(id, { disabled = false, generation = 3 } = {}) {
      insertUser.run(id, disabled ? 1 : 0, generation)
    },
    session(id, sessionToken, userId, stamp = 3) {
      insertSession.run(id, sessionToken, userId, stamp)
    },
  }
  const reads = countD1RoundTrips(createSqliteD1(sqlite))
  const generation = { prepareSignIn: vi.fn(), preparePasswordChange: vi.fn() }
  const getSignedCookie = vi.fn(async () => token)
  const guard = createSessionAccountGuard(
    drizzle(reads.db as Parameters<typeof drizzle>[0]),
    schema,
    generation,
  ) as unknown as (context: unknown) => Promise<void>
  const signingKey = crypto.randomUUID()
  const run = (context: GuardContext = {}) =>
    guard({
      ...context,
      getSignedCookie,
      context: { authCookies: { sessionToken: { name: 'custom.session' } }, secret: signingKey },
    })
  return { run, sqlite, store, reads, generation, getSignedCookie, signingKey }
}

const unauthorized = { status: 'UNAUTHORIZED', body: { message: 'Unauthorized' } }
const passwordChange = { path: '/change-password', body: { revokeOtherSessions: true } }

describe('Better Auth session dispatch account guard', () => {
  it('does not read the database when no signed session cookie exists', async () => {
    const { run, reads, generation, getSignedCookie, signingKey } = setup()
    await expect(run(passwordChange)).resolves.toBeUndefined()
    expect(getSignedCookie).toHaveBeenCalledWith('custom.session', signingKey)
    expect(reads.count).toBe(0)
    expect(generation.preparePasswordChange).not.toHaveBeenCalled()
  })

  it('lets Better Auth handle an unknown or revoked session without preparing a password change', async () => {
    const { run, store, reads, generation } = setup(crypto.randomUUID())
    store.user('user-123')
    store.session('session-other', crypto.randomUUID(), 'user-123')
    await expect(run(passwordChange)).resolves.toBeUndefined()
    expect(reads.count).toBe(1)
    expect(generation.preparePasswordChange).not.toHaveBeenCalled()
  })

  it('allows an active owner found through the supplied custom user and session tables', async () => {
    const token = crypto.randomUUID()
    const { run, store, reads } = setup(token)
    store.user('user-123')
    store.session('session-1', token, 'user-123')
    await expect(run()).resolves.toBeUndefined()
    expect(reads.count).toBe(1)
  })

  it.each([
    ['disabled', (store: Store) => store.user('user-123', { disabled: true })],
    [
      'disabled, stale-stamped',
      (store: Store) => store.user('user-123', { disabled: true, generation: 4 }),
    ],
    ['missing', () => {}],
  ])('denies a %s session owner and prepares no credential write', async (_state, seed) => {
    const token = crypto.randomUUID()
    const { run, store, generation } = setup(token)
    seed(store)
    store.session('session-1', token, 'user-123')
    await expect(run(passwordChange)).rejects.toMatchObject(unauthorized)
    await expect(run(passwordChange)).rejects.toBeInstanceOf(InactiveSessionError)
    expect(generation.preparePasswordChange).not.toHaveBeenCalled()
  })

  it('judges only the owner of the presented session token', async () => {
    const activeToken = crypto.randomUUID()
    const disabledToken = crypto.randomUUID()
    const active = setup(activeToken)
    const disabled = setup(disabledToken)
    for (const { store } of [active, disabled]) {
      store.user('user-active')
      store.user('user-disabled', { disabled: true })
      store.session('session-active', activeToken, 'user-active')
      store.session('session-disabled', disabledToken, 'user-disabled')
    }
    await expect(active.run()).resolves.toBeUndefined()
    await expect(disabled.run()).rejects.toBeInstanceOf(InactiveSessionError)
  })

  it.each([true, false])(
    'prepares a password change for a current-generation session (revoke others: %s)',
    async (revokeOtherSessions) => {
      const token = crypto.randomUUID()
      const { run, store, generation } = setup(token)
      store.user('user-123', { generation: 4 })
      store.session('session-1', token, 'user-123', 4)
      await expect(
        run({ path: '/change-password', body: { revokeOtherSessions } }),
      ).resolves.toBeUndefined()
      expect(generation.preparePasswordChange).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        userId: 'user-123',
        generation: 4,
        revoke: revokeOtherSessions,
      })
    },
  )

  it('does not prepare a password change for a session stamped before a credential revocation', async () => {
    const token = crypto.randomUUID()
    const { run, store, generation } = setup(token)
    store.user('user-123', { generation: 5 })
    store.session('session-1', token, 'user-123', 4)
    await expect(run(passwordChange)).resolves.toBeUndefined()
    expect(generation.preparePasswordChange).not.toHaveBeenCalled()
  })

  it('prepares an email sign-in only when the body names an email', async () => {
    const { run, generation } = setup()
    await expect(
      run({ path: '/sign-in/email', body: { email: 'ada@example.com' } }),
    ).resolves.toBeUndefined()
    await expect(run({ path: '/sign-in/email', body: {} })).resolves.toBeUndefined()
    expect(generation.prepareSignIn).toHaveBeenCalledExactlyOnceWith('ada@example.com')
  })

  it('propagates an unrelated session lookup failure rather than treating it as inactive', async () => {
    const { run, sqlite, reads } = setup(crypto.randomUUID())
    sqlite.exec('DROP TABLE guard_custom_session')
    const error = await run().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(InactiveSessionError)
    expect(error).toMatchObject({ cause: expect.any(Error) })
    expect(reads.count).toBe(1)
  })
})

describe('Better Auth session API proxy', () => {
  function sessionApi() {
    const statement = {
      bind: () => statement,
      first: async () => null,
      run: async () => ({}),
      all: async () => ({}),
      raw: async () => [],
    }
    const auth = createBetterAuth({
      database: { prepare: () => statement },
      secret: crypto.randomUUID() + crypto.randomUUID(),
      baseURL: 'https://example.com',
      trustedOrigins: ['https://example.com'],
    })
    return auth.api.getSession as unknown as (options: Record<string, unknown>) => Promise<unknown>
  }

  it('normalizes an inactive account denial to null for direct session reads', async () => {
    getSession.mockRejectedValueOnce(new InactiveSessionError())
    await expect(sessionApi()({ headers: new Headers() })).resolves.toBeNull()
  })

  it.each(['asResponse', 'returnHeaders', 'returnStatus'])(
    'preserves the inactive account error for %s mode',
    async (mode) => {
      const failure = new InactiveSessionError()
      getSession.mockRejectedValueOnce(failure)
      await expect(sessionApi()({ headers: new Headers(), [mode]: true })).rejects.toBe(failure)
    },
  )

  it('propagates unrelated errors from direct session reads', async () => {
    const failure = new Error('unrelated session error')
    getSession.mockRejectedValueOnce(failure)
    await expect(sessionApi()({ headers: new Headers() })).rejects.toBe(failure)
  })
})
