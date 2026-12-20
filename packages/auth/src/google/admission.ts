import { defineRequestState, tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import { generateId } from '@better-auth/core/utils/id'
import type { DBAdapter } from 'better-auth'
import { APIError } from 'better-auth/api'
import type { BetterAuthTables } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'

export const GOOGLE_ISSUER = 'https://accounts.google.com'

export type GoogleAdmissionHook = (input: {
  readonly claims: Readonly<{
    sub: string
    email: string
    email_verified: true
    hd?: string
  }>
  readonly request: Request
}) => boolean | Promise<boolean>

type CallbackContext = {
  path?: string
  params?: Record<string, unknown>
  request?: Request
}

export type GoogleAdmission = {
  authorize: (
    profile: Record<string, unknown> | undefined,
    context: CallbackContext,
  ) => Promise<boolean>
  protect: (adapter: DBAdapter, db: KitRepoDb, tables: BetterAuthTables) => void
}

type NewUser = BetterAuthTables['user']['$inferInsert']
type NewAccount = BetterAuthTables['account']['$inferInsert']
type Approval = { sub: string; email: string; user?: NewUser }

function isGoogleCallback(context?: CallbackContext | null) {
  return context?.path === '/callback/:id' && context.params?.id === 'google'
}

function stageUser(approval: Approval | null, data: Record<string, unknown>) {
  if (!approval || approval.email !== data.email || data.emailVerified !== true)
    throw new APIError('FORBIDDEN', { code: 'signup_disabled' })
  // Better Auth creates the User and Account in that order. On D1 its adapter
  // transaction is a pass-through. Hold the User until the Account hook has run.
  const pending = { ...(data as NewUser), id: generateId() }
  approval.user = pending
  return pending
}

export function createGoogleAdmission(
  hook: GoogleAdmissionHook | undefined,
): GoogleAdmission | undefined {
  if (hook === undefined) return
  if (typeof hook !== 'function') throw new Error('Invalid Google admission hook')

  const admitted = defineRequestState<Approval | null>(() => null)

  const authorize: GoogleAdmission['authorize'] = async (profile, context) => {
    const { request } = context
    // The callback passes through the provider's domain-filtered ID-token profile.
    if (!(isGoogleCallback(context) && request && profile)) return false
    const { sub, email, email_verified, hd } = profile
    if (typeof sub !== 'string' || typeof email !== 'string' || email_verified !== true)
      return false
    try {
      const allowed = await Promise.resolve(
        hook({
          claims: { sub, email, email_verified, ...(typeof hd === 'string' ? { hd } : {}) },
          request,
        }),
      )
      if (allowed !== true) return false
    } catch {
      // Do not leak product errors through the OAuth redirect or the auth logger.
      return false
    }
    await admitted.set({ sub, email: email.toLowerCase() })
    return true
  }

  function protect(adapter: DBAdapter, db: KitRepoDb, { user, account }: BetterAuthTables) {
    const { create } = adapter

    async function persistPair(pending: NewUser, sub: string, linked: NewAccount) {
      if (
        linked.providerId !== 'google' ||
        linked.issuer !== GOOGLE_ISSUER ||
        linked.accountId !== sub ||
        linked.userId !== pending.id
      )
        throw new APIError('INTERNAL_SERVER_ERROR', { code: 'unable_to_create_user' })
      // A losing Account insert must roll back its User, even when the emails differ.
      const [, [createdAccount]] = await db.batch([
        db.insert(user).values(pending),
        db
          .insert(account)
          .values({ ...linked, id: generateId() })
          .returning(),
      ])
      await admitted.set(null)
      return createdAccount
    }

    adapter.create = async <T extends Record<string, unknown>, R = T>(
      query: Parameters<DBAdapter['create']>[0],
    ): Promise<R> => {
      if (
        (query.model === 'user' || query.model === 'account') &&
        isGoogleCallback(tryGetCurrentAuthEndpointContext())
      ) {
        const approval = await admitted.get()
        if (query.model === 'user') return stageUser(approval, query.data) as R
        if (approval?.user)
          return (await persistPair(approval.user, approval.sub, query.data as NewAccount)) as R
      }
      return create<T, R>(query as Parameters<typeof create<T, R>>[0])
    }
  }

  return { authorize, protect }
}
