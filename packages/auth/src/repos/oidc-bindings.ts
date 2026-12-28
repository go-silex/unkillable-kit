/**
 * Bindings of a verified OpenID subject to one local User, over the opt-in `oidc_subjects` schema
 * set (ADR-0036). Without the set, every call throws. These functions check no authority: the App
 * decides who may bind, and from which proof.
 */
import { and, eq, sql } from 'drizzle-orm'
import { baUser } from '../better-auth-schema'
import { oidcSubject } from '../oidc/oidc-subject-schema'
import { isAccountActive } from './account-state'
import type { KitRepoDb } from './db-type'

/** The issuer and subject of an identity `@kit/auth/oidc-client` verified, never of raw input. */
export type OidcSubject = { issuer: string; subject: string }

export type OidcUser = { status: 'active' | 'disabled'; userId: string } | { status: 'missing' }

export type OidcBindingOutcome =
  /** The subject belongs to this active User, from this call or an earlier one. */
  | 'bound'
  /**
   * The subject belongs to another User, by a binding or a provider link, or this User holds
   * another subject of the issuer.
   */
  | 'conflict'
  /** The User is missing or disabled. */
  | 'ineligible'

/** The User bound to the subject. Email and other claims are never consulted. */
export async function findOidcUser(
  db: KitRepoDb,
  { issuer, subject }: OidcSubject,
): Promise<OidcUser> {
  const [row] = await db
    .select({ userId: baUser.id, disabled: baUser.disabled })
    .from(oidcSubject)
    .innerJoin(baUser, eq(baUser.id, oidcSubject.userId))
    .where(and(eq(oidcSubject.issuer, issuer), eq(oidcSubject.subject, subject)))
    .limit(1)
  if (!row) return { status: 'missing' }
  return { status: row.disabled ? 'disabled' : 'active', userId: row.userId }
}

/**
 * Binds the subject to an active User, and never moves an existing binding. The statement also
 * refuses a subject another User holds as a provider link; the set's trigger refuses the opposite
 * order. Its keys arbitrate concurrent attempts: one wins and the others read its result.
 */
export async function bindOidcSubject(
  db: KitRepoDb,
  { issuer, subject, userId }: OidcSubject & { userId: string },
): Promise<OidcBindingOutcome> {
  await db.run(sql`
    INSERT INTO oidc_subject (issuer, subject, user_id)
    SELECT ${issuer}, ${subject}, id FROM "user"
    WHERE id = ${userId} AND disabled = 0
      AND NOT EXISTS (
        SELECT 1 FROM account
        WHERE issuer = ${issuer} AND account_id = ${subject} AND user_id <> ${userId}
      )
    ON CONFLICT DO NOTHING`)
  const bound = await findOidcUser(db, { issuer, subject })
  if (bound.status === 'missing') {
    return (await isAccountActive(db, userId)) ? 'conflict' : 'ineligible'
  }
  if (bound.userId !== userId) return 'conflict'
  return bound.status === 'active' ? 'bound' : 'ineligible'
}
