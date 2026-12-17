/**
 * Primary selection over the `login_addresses` set (ADR-0031 D5): the holder promotes one of their
 * verified secondaries. Internal Kit writer, reached only through the opt-in's `promote` operation,
 * after the holder state it reads with request shows the whole set in force (D9, D10).
 */
import { and, eq, sql } from 'drizzle-orm'
import { baUser } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { noRecoveryInFlight } from './recovery'
import { loginAddress } from './schema'

export type LoginAddressPromotionOutcome =
  { ok: true; address: string } | { ok: false; reason: 'not-secondary' | 'recovery-in-progress' }

/**
 * Promotes `address`, already normalized, to the primary of `userId` in one batch. The first
 * statement turns the User's primary row into a verified secondary, only while `address` is a
 * secondary of that User, its primary is verified and no reset to that primary is in flight
 * ({@link noRecoveryInFlight}). The second sets `user.email` and `emailVerified` only when the first
 * changed a row: `changes()` counts the previous statement of the batch, not trigger writes. The
 * set's `user` triggers then move the promoted address from secondary to primary. The former
 * primary keeps its normalized form, so an adopted primary stored in another spelling is kept as
 * the address it was held as. Each committed state has one primary; a failed condition or a
 * statement that fails writes nothing. Sessions, Accounts and the credential generation stay.
 *
 * The last statement reads, in the same transaction, whether a live reservation is what refused
 * the change: `recovery-in-progress`, which a later attempt may pass. Any other refusal means the
 * target is not, or no longer, a secondary of a verified holder: `not-secondary`.
 */
export async function promoteLoginAddress(
  db: KitRepoDb,
  { userId, address, now }: { userId: string; address: string; now: number },
): Promise<LoginAddressPromotionOutcome> {
  const idle = noRecoveryInFlight(userId, now)
  const [, promoted, [guard]] = await db.batch([
    db
      .update(loginAddress)
      .set({ kind: 'secondary' })
      .where(
        and(
          eq(loginAddress.userId, userId),
          eq(loginAddress.kind, 'primary'),
          sql`exists (select 1 from login_address as target
            where target.user_id = ${userId} and target.address = ${address}
              and target.kind = 'secondary')`,
          sql`exists (select 1 from "user" as u where u.id = ${userId} and u.email_verified = 1)`,
          idle,
        ),
      ),
    db
      .update(baUser)
      .set({ email: address, emailVerified: true, updatedAt: new Date(now) })
      .where(and(eq(baUser.id, userId), sql`changes() = 1`))
      .returning({ email: baUser.email }),
    db
      .select({ idle: sql<number>`${idle}` })
      .from(baUser)
      .where(eq(baUser.id, userId)),
  ])
  if (promoted[0]) return { ok: true, address }
  return { ok: false, reason: guard?.idle === 0 ? 'recovery-in-progress' : 'not-secondary' }
}
