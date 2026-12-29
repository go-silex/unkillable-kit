/**
 * Recovery reservations: the order between a reset's handoff to the port and a primary change
 * (ADR-0031 D7, D8). Internal Kit code.
 *
 * A reset reserves its User in one conditional write that succeeds only while its recipient is
 * that User's primary and the reset token Better Auth stored for that User is unexpired, keeps the
 * reservation while the port has the mail, then deletes it. A
 * primary change that commits under {@link noRecoveryInFlight} is ordered against that write by
 * D1: either it commits first, so the reservation fails and nothing is sent, or it is refused
 * until no delivery is in flight. Promotion (`promotion.ts`) commits under it; a primary an App
 * writes directly is not ordered against delivery.
 *
 * Each reservation is a `verification` row with its own random id, so releasing one never removes
 * another. It expires one reset token lifetime after the token's stored expiry: a mail still in
 * flight once it lapses carries an expired link.
 */

import { eq, type SQL, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import type { ResetHandoff } from '../auth-email'
import { baUser, baVerification } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { resetPasswordIdentifier } from '../verification-identifier'
import { loginAddress, loginAddressKey } from './schema'

const RESERVATION_PREFIX = 'login-address-recovery:'

export type RecoveryReservation = {
  id: string
  /** `recovery` for a verified primary; an unverified primary keeps the reset ordinary. */
  purpose: 'recovery' | undefined
  /** Epoch milliseconds at which the reset token, as Better Auth stored it, expires. */
  tokenExpiresAt: number
}

/** Reset handoff without `deliver`: reserving does not send. */
type RecoveryReset = Omit<Parameters<ResetHandoff>[0], 'deliver'>

/**
 * Reserves `userId` for a reset to `to` with `token`, only while `to` is that User's primary and
 * the stored token is that User's and unexpired. The reservation expires `tokenLifetime`
 * milliseconds after the token. `null`: a condition failed, and nothing was written. Throws when
 * the store cannot be written; the error never names the address (D10).
 */
export async function reserveRecovery(
  db: KitRepoDb,
  reset: RecoveryReset,
): Promise<RecoveryReservation | null> {
  const { userId, to, tokenLifetime } = reset
  const key = loginAddressKey(to)
  if (key === null) return null
  const tokenIdentifier = await resetPasswordIdentifier(reset.token)
  const id = crypto.randomUUID()
  const now = Date.now()
  let reserved: { value: string; expiresAt: Date }[]
  try {
    // The joined `verification` row is the reset token; the inserted one is the reservation.
    reserved = await db
      .insert(baVerification)
      .select(
        sql`select ${id}, ${RESERVATION_PREFIX + userId},
          case when ${baUser.emailVerified} = 1 then 'recovery' else 'ordinary' end,
          ${baVerification.expiresAt} + ${tokenLifetime}, ${now}, ${now}
        from ${loginAddress}
          join ${baUser} on ${baUser.id} = ${loginAddress.userId}
          join ${baVerification} on ${baVerification.identifier} = ${tokenIdentifier}
            and ${baVerification.value} = ${loginAddress.userId}
            and ${baVerification.expiresAt} > ${now}
        where ${loginAddress.userId} = ${userId} and ${loginAddress.address} = ${key}
          and ${loginAddress.kind} = 'primary'`,
      )
      .returning({ value: baVerification.value, expiresAt: baVerification.expiresAt })
  } catch (error) {
    throw new Error('login address store unavailable', {
      cause: error instanceof DrizzleQueryError ? error.cause : error,
    })
  }
  const [row] = reserved
  if (!row) return null
  return {
    id,
    purpose: row.value === 'recovery' ? 'recovery' : undefined,
    tokenExpiresAt: row.expiresAt.getTime() - tokenLifetime,
  }
}

/** Deletes this reservation only; a later one of the same User stays. */
export async function releaseRecovery(db: KitRepoDb, id: string): Promise<void> {
  await db.delete(baVerification).where(eq(baVerification.id, id))
}

/**
 * The condition a primary change of `userId` commits under: no reservation of that User unexpired
 * at `now` (epoch milliseconds). Include it in the change's own conditional write, not in an
 * earlier read.
 */
export function noRecoveryInFlight(userId: string, now: number): SQL {
  return sql`not exists (select 1 from ${baVerification}
    where ${baVerification.identifier} = ${RESERVATION_PREFIX + userId}
      and ${baVerification.expiresAt} > ${now})`
}
