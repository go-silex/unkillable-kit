import { defineRequestState, tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import type { DBAdapter } from 'better-auth'
import { APIError } from 'better-auth/api'
import { and, eq, exists, gt, isNotNull, ne, type SQL, sql } from 'drizzle-orm'
import type { BetterAuthTables } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { isCredentialGeneration } from '../snapshot/hosted-principal'

type Generation = { userId: string; generation: number }
export type PasswordChange = Generation & { sessionId: string; revoke: boolean }

export function createSessionGeneration(db: KitRepoDb, schema: BetterAuthTables, google: boolean) {
  const { user, session, account } = schema
  const verified = defineRequestState<Generation | null>(() => null)
  const passwordChange = defineRequestState<PasswordChange | null>(() => null)

  async function activeGeneration(where: SQL): Promise<Generation | null> {
    const [row] = await db
      .select({ userId: user.id, generation: user.credentialGeneration })
      .from(user)
      .where(and(where, eq(user.disabled, false)))
      .limit(1)
    return row && isCredentialGeneration(row.generation) ? row : null
  }

  async function stamp({ userId }: { userId: string }, context?: { path?: string } | null) {
    const proof = await (context?.path === '/sign-in/email' || context?.path === '/change-password'
      ? verified.get()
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
    // Better Auth removes the sessions itself when explicitly rotating the cookie.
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
    const accountRows = revoke
      ? await update
      : (
          await db.batch([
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
        )[0]
    const [changed] = accountRows
    if (!changed) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
    await verified.set({ userId, generation: generation + 1 })
    return changed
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

  function protect(adapter: DBAdapter): DBAdapter {
    const { findOne, findMany, count, update } = adapter
    adapter.findOne = (query) =>
      findOne(query.model === 'session' ? { ...query, where: readWhere(query.where) } : query)
    adapter.findMany = (query) =>
      findMany(query.model === 'session' ? { ...query, where: readWhere(query.where) } : query)
    adapter.count = (query) =>
      count(query.model === 'session' ? { ...query, where: readWhere(query.where) } : query)
    adapter.update = async <T>(query: Parameters<DBAdapter['update']>[0]): Promise<T | null> => {
      if (query.model === 'session') return update<T>({ ...query, where: readWhere(query.where) })
      const password: unknown = query.update.password
      if (
        query.model !== 'account' ||
        typeof password !== 'string' ||
        tryGetCurrentAuthEndpointContext()?.path !== '/change-password'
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
      await verified.set(await activeGeneration(eq(user.email, email.toLowerCase())))
    },
    async preparePasswordChange(change: PasswordChange) {
      await passwordChange.set(change)
    },
    protect,
    stamp,
  }
}
