/**
 * Sign-in and recovery through verified login addresses (ADR-0031 D7, D8, D10), composed only by
 * the `loginAddresses` opt-in with the rest of the lifecycle.
 *
 * The lookups of password sign-in and sign-up, magic-link verification and password reset read
 * the stored primary first, exactly as before. Only an address that lookup misses is read from
 * `login_address`, which resolves it to its holder: a verified secondary, or a primary stored in
 * another spelling or promoted between the two reads. A password reset resolves only the address
 * that is the primary: a verified secondary is unknown to it, so no reset reaches an address other
 * than the one named. A pending request is never held there, so it neither resolves nor hides a
 * holder. An unreadable store refuses the request: the address is never treated as unknown, so no
 * User is created for it.
 */
import type { BetterAuthPlugin } from 'better-auth'
import { createAuthMiddleware } from 'better-auth/api'
import type { ResetHandoff } from '../auth-email'
import type { AddressHolder } from '../policy/session-generation'
import type { KitRepoDb } from '../repos/db-type'
import { findLoginAddressHolder } from '../repos/login-addresses'
import { releaseRecovery, reserveRecovery } from './recovery'
import { loginAddressKey } from './schema'

const RESET_PATH = '/request-password-reset'

/** Better Auth endpoints whose account lookup reaches the holder of a login address. */
const RESOLVED_PATHS: Readonly<Record<string, true>> = {
  '/sign-in/email': true,
  '/sign-up/email': true,
  '/magic-link/verify': true,
  [RESET_PATH]: true,
}

export function createLoginAddressResolution(db: KitRepoDb) {
  const addressHolder: AddressHolder = async (address) =>
    (await findLoginAddressHolder(db, address))?.userId ?? null

  // Better Auth merges a context a before hook returns into this endpoint call only.
  const resolveLookups = createAuthMiddleware(async (ctx) => {
    const adapter = ctx.context.internalAdapter
    const resetting = ctx.path === RESET_PATH
    const findHolder = async (email: string) => {
      const holder = await findLoginAddressHolder(db, email)
      if (!holder || (resetting && holder.kind !== 'primary')) return null
      const user = await adapter.findUserById(holder.userId)
      // A promotion between the two reads must not redirect the reset to the new primary.
      if (resetting && user && loginAddressKey(user.email) !== loginAddressKey(email)) return null
      return user
    }
    const findUserByEmail: typeof adapter.findUserByEmail = async (email, options) => {
      const found = await adapter.findUserByEmail(email, options)
      if (found) return found
      const user = await findHolder(email)
      if (!user) return null
      return {
        user,
        accounts: options?.includeAccounts ? await adapter.findAccounts(user.id) : [],
      }
    }
    return { context: { context: { internalAdapter: { ...adapter, findUserByEmail } } } }
  })

  const plugin = {
    id: 'kit-login-address-resolution',
    hooks: {
      before: [
        { matcher: (ctx) => RESOLVED_PATHS[ctx.path ?? ''] === true, handler: resolveLookups },
      ],
    },
  } satisfies BetterAuthPlugin

  /**
   * Runs at the handoff to the port. It reserves the User, which succeeds only while `to` is still
   * its primary and the reset token Better Auth stored is unexpired: after a primary change
   * committed since Better Auth looked the User up, nothing is sent, never redirected. The
   * reservation lasts until the port returns (`recovery.ts`). A verified primary makes the send
   * `recovery`; an unverified one stays ordinary. A failed reservation or a handoff after the
   * token's stored expiry throws: Better Auth logs the failed send and answers as for any reset
   * request.
   */
  const resetHandoff: ResetHandoff = async ({ userId, to, token, tokenLifetime, deliver }) => {
    const reservation = await reserveRecovery(db, { userId, to, token, tokenLifetime })
    if (!reservation)
      throw new Error('reset recipient is no longer the primary or its token expired')
    try {
      // Nothing is awaited between this check and the port: a mail handed over starts before its
      // token's stored expiry, while the reservation still has a token lifetime to run.
      if (Date.now() >= reservation.tokenExpiresAt)
        throw new Error('reset token expired before the handoff')
      await deliver(reservation.purpose)
    } finally {
      // A reservation left behind expires on its own; until then it holds the primary.
      await releaseRecovery(db, reservation.id).catch(() => {
        console.warn(
          JSON.stringify({ level: 'warn', msg: 'login_address_recovery_release_failed', userId }),
        )
      })
    }
  }

  return { plugin, addressHolder, resetHandoff }
}
