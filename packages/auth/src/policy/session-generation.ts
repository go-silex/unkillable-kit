import {
  defineRequestState,
  getCurrentDBAdapterAsyncLocalStorage,
  tryGetCurrentAuthEndpointContext,
} from '@better-auth/core/context'
import { D1_IN_ARRAY_CHUNK } from '@kit/db'
import type { DBAdapter } from 'better-auth'
import { APIError } from 'better-auth/api'
import { and, eq, exists, gt, isNotNull, ne, type SQL, sql } from 'drizzle-orm'
import type { BetterAuthTables } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { isCredentialGeneration } from '../snapshot/hosted-principal'

type Generation = { userId: string; generation: number }
export type PasswordChange = Generation & { sessionId: string; revoke: boolean }
type AfterCommit = NonNullable<
  ReturnType<Awaited<ReturnType<typeof getCurrentDBAdapterAsyncLocalStorage>>['getStore']>
>
type HeldEnd = { store: AfterCommit; queue: AfterCommit['pendingHooks'] }

/** The User holding `address` in the login address set, or `null` (ADR-0031 D7). */
export type AddressHolder = (address: string) => Promise<string | null>

export function createSessionGeneration(
  db: KitRepoDb,
  schema: BetterAuthTables,
  google: boolean,
  addressHolder?: AddressHolder,
) {
  const { user, session, account } = schema
  const verified = defineRequestState<Generation | null>(() => null)
  const passwordChange = defineRequestState<PasswordChange | null>(() => null)
  const signUpPassword = defineRequestState<{ userId: string; hash: string } | null>(() => null)
  const heldEnd = defineRequestState<HeldEnd | null>(() => null)

  const path = () => tryGetCurrentAuthEndpointContext()?.path

  async function activeGeneration(where: SQL | undefined): Promise<Generation | null> {
    const [row] = await db
      .select({ userId: user.id, generation: user.credentialGeneration })
      .from(user)
      .where(and(where, eq(user.disabled, false)))
      .limit(1)
    return row && isCredentialGeneration(row.generation) ? row : null
  }

  // Sign-up binds its session to the generation its own credential write established: the
  // credential must still hold the hash this request wrote.
  async function signUpGeneration(userId: string) {
    const written = await signUpPassword.get()
    if (written?.userId !== userId) return null
    const credential = db
      .select({ id: account.id })
      .from(account)
      .where(
        and(
          eq(account.userId, user.id),
          eq(account.providerId, 'credential'),
          eq(account.password, written.hash),
        ),
      )
    return activeGeneration(and(eq(user.id, userId), exists(credential)))
  }

  async function stamp({ userId }: { userId: string }, context?: { path?: string } | null) {
    const at = context?.path
    const proof = await (at === '/sign-in/email' || at === '/change-password'
      ? verified.get()
      : at === '/sign-up/email'
        ? signUpGeneration(userId)
        : activeGeneration(eq(user.id, userId))
    ).catch(() => null)
    if (!proof || proof.userId !== userId) {
      throw new APIError('UNAUTHORIZED', {
        message: 'Invalid email or password',
        ...(google ? { code: 'account_inactive' } : {}),
      })
    }
    return { data: { credentialGeneration: proof.generation } }
  }

  // Better Auth's delete hooks plan relying-party logout for each ended session; the rows are
  // removed only by the guarded batch below, and the hooks run after it commits.
  async function planOtherSessionsEnd(userId: string, sessionId: string) {
    const others = await db
      .select({ token: session.token })
      .from(session)
      .where(and(eq(session.userId, userId), ne(session.id, sessionId)))
    const endpoint = tryGetCurrentAuthEndpointContext()
    if (!endpoint) throw new APIError('INTERNAL_SERVER_ERROR')
    for (let at = 0; at < others.length; at += D1_IN_ARRAY_CHUNK) {
      const tokens = others.slice(at, at + D1_IN_ARRAY_CHUNK).map(({ token }) => token)
      await endpoint.context.internalAdapter.deleteSessions(tokens)
    }
  }

  async function rotate(change: PasswordChange, accountId: string, password: string) {
    const { userId, generation, sessionId, revoke } = change
    const active = exists(
      db
        .select({ id: user.id })
        .from(user)
        .where(
          and(
            eq(user.id, userId),
            eq(user.disabled, false),
            eq(user.credentialGeneration, generation),
          ),
        ),
    )
    // Better Auth issues a replacement session itself when explicitly rotating the cookie.
    const initiatingSession = revoke
      ? undefined
      : exists(
          db
            .select({ id: session.id })
            .from(session)
            .where(
              and(
                eq(session.id, sessionId),
                eq(session.userId, userId),
                eq(session.credentialGeneration, generation),
                gt(session.expiresAt, new Date()),
              ),
            ),
        )
    const update = db
      .update(account)
      .set({ password })
      .where(
        and(
          eq(account.id, accountId),
          eq(account.userId, userId),
          eq(account.providerId, 'credential'),
          eq(account.accountId, userId),
          isNotNull(account.password),
          ne(account.password, password),
          active,
          initiatingSession,
        ),
      )
      .returning()
    let committed = false
    try {
      if (!revoke) await planOtherSessionsEnd(userId, sessionId)
      // `changes()` counts only the previous statement's own rows, not trigger writes.
      const [accountRows] = revoke
        ? await db.batch([
            update,
            db.delete(session).where(and(eq(session.userId, userId), sql`changes() = 1`)),
          ])
        : await db.batch([
            update,
            db
              .update(session)
              .set({ credentialGeneration: generation + 1 })
              .where(
                and(
                  eq(session.id, sessionId),
                  eq(session.userId, userId),
                  eq(session.credentialGeneration, generation),
                  sql`changes() = 1`,
                ),
              ),
            db
              .delete(session)
              .where(
                and(eq(session.userId, userId), ne(session.id, sessionId), sql`changes() = 1`),
              ),
          ])
      const [changed] = accountRows
      if (!changed) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
      committed = true
      await verified.set({ userId, generation: generation + 1 })
      return changed
    } finally {
      // Logout work queued for the ended sessions runs only after a confirmed password update.
      const held = await heldEnd.get()
      if (held) {
        if (committed) held.queue.push(...held.store.pendingHooks)
        held.store.pendingHooks = held.queue
      }
    }
  }

  // A scalar expression lets the Drizzle adapter apply the same predicate before ordering,
  // limits and projection. Only the outer reference follows Drizzle's relational query alias.
  const owner = sql.identifier('session_owner')
  const currentGeneration = sql`(select ${owner}.${sql.identifier(user.credentialGeneration.name)}
    from ${user} as ${owner}
    where ${owner}.${sql.identifier(user.id.name)} = ${session.userId}
      and ${owner}.${sql.identifier(user.disabled.name)} = 0)`
  function readWhere(where: Parameters<DBAdapter['findOne']>[0]['where'] = []) {
    // Better Auth types filter values as scalars; its pinned Drizzle adapter passes this
    // SQL operand through unchanged. It contains only schema-owned identifiers.
    return [
      ...where,
      { field: 'credentialGeneration', value: currentGeneration as unknown as number },
    ]
  }

  // A prepared password change ends sessions; its session lists and deletions serve that.
  async function endingSessions() {
    return path() === '/change-password' && (await passwordChange.get()) !== null
  }

  function protect(adapter: DBAdapter): DBAdapter {
    const { findOne, findMany, count, update, deleteMany, create } = adapter
    adapter.findOne = (query) =>
      findOne(query.model === 'session' ? { ...query, where: readWhere(query.where) } : query)
    adapter.findMany = async (query) =>
      findMany(
        query.model === 'session' && !(await endingSessions())
          ? { ...query, where: readWhere(query.where) }
          : query,
      )
    adapter.count = (query) =>
      count(query.model === 'session' ? { ...query, where: readWhere(query.where) } : query)
    adapter.deleteMany = async (query) => {
      if (query.model !== 'session' || !(await endingSessions())) return deleteMany(query)
      // Defer to the guarded credential batch, and hold the after-commit work its delete hooks
      // queue until that batch confirms the password update.
      const store = (await getCurrentDBAdapterAsyncLocalStorage()).getStore()
      if (!store?.isTransactionActive) throw new APIError('INTERNAL_SERVER_ERROR')
      if (!(await heldEnd.get())) {
        await heldEnd.set({ store, queue: store.pendingHooks })
        store.pendingHooks = []
      }
      return 0
    }
    adapter.create = async <T extends Record<string, unknown>, R = T>(
      query: Parameters<DBAdapter['create']>[0],
    ): Promise<R> => {
      const { userId, password } = query.data
      if (
        query.model === 'account' &&
        path() === '/sign-up/email' &&
        typeof userId === 'string' &&
        typeof password === 'string'
      ) {
        await signUpPassword.set({ userId, hash: password })
      }
      return create<T, R>(query as Parameters<typeof create<T, R>>[0])
    }
    adapter.update = async <T>(query: Parameters<DBAdapter['update']>[0]): Promise<T | null> => {
      if (query.model === 'session') return update<T>({ ...query, where: readWhere(query.where) })
      const password: unknown = query.update.password
      if (
        query.model !== 'account' ||
        typeof password !== 'string' ||
        path() !== '/change-password'
      )
        return update<T>(query)
      const change = await passwordChange.get()
      if (!change) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
      const id = query.where[0]?.value
      if (typeof id !== 'string') throw new APIError('INTERNAL_SERVER_ERROR')
      return (await rotate(change, id, password)) as T
    }
    return adapter
  }

  return {
    async prepareSignIn(email: string) {
      // The same order as the sign-in lookup: the stored primary first, then the login address set.
      let proof = await activeGeneration(eq(user.email, email.toLowerCase()))
      let holder: string | null = null
      if (!proof && addressHolder) {
        const pending: Promise<string | null> = addressHolder(email)
        holder = await pending
      }
      if (holder !== null) proof = await activeGeneration(eq(user.id, holder))
      await verified.set(proof)
    },
    async preparePasswordChange(change: PasswordChange) {
      await passwordChange.set(change)
    },
    protect,
    stamp,
  }
}
