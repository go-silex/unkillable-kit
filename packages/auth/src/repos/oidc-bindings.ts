/**
 * Bindings of a verified OpenID subject to one local User (ADR-0036). A binding is a Better Auth
 * `account` row: the core unique index on (`issuer`, `account_id`) gives each subject one User.
 * These functions check no authority. The App decides who may bind, and from which proof.
 */
import { and, eq, sql } from 'drizzle-orm'
import { baAccount, baUser } from '../better-auth-schema'
import { isAccountActive } from './account-state'
import type { KitRepoDb } from './db-type'

/** The issuer and subject of an identity `@kit/auth/oidc-client` verified, never of raw input. */
export type OidcSubject = { issuer: string; subject: string }

export type OidcUser = { status: 'active' | 'disabled'; userId: string } | { status: 'missing' }

export type OidcBindingOutcome =
  /** The subject belongs to this active User, from this call or an earlier one. */
  | 'bound'
  /** The subject belongs to another User, or this User holds another subject of the issuer. */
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
    .from(baAccount)
    .innerJoin(baUser, eq(baUser.id, baAccount.userId))
    .where(and(eq(baAccount.issuer, issuer), eq(baAccount.accountId, subject)))
    .limit(1)
  if (!row) return { status: 'missing' }
  return { status: row.disabled ? 'disabled' : 'active', userId: row.userId }
}

/**
 * Binds the subject to an active User, and never moves an existing binding. One statement checks
 * and writes, so of concurrent attempts one wins and the others read its result.
 */
export async function bindOidcSubject(
  db: KitRepoDb,
  { issuer, subject, userId }: OidcSubject & { userId: string },
): Promise<OidcBindingOutcome> {
  const now = Date.now()
  await db.run(sql`
    INSERT INTO account (id, account_id, provider_id, issuer, user_id, created_at, updated_at)
    SELECT ${crypto.randomUUID()}, ${subject}, 'oidc', ${issuer}, id, ${now}, ${now}
    FROM "user"
    WHERE id = ${userId} AND disabled = 0
      AND NOT EXISTS (SELECT 1 FROM account WHERE user_id = ${userId} AND issuer = ${issuer})
    ON CONFLICT (issuer, account_id) DO NOTHING`)
  const bound = await findOidcUser(db, { issuer, subject })
  if (bound.status === 'missing') {
    return (await isAccountActive(db, userId)) ? 'conflict' : 'ineligible'
  }
  if (bound.userId !== userId) return 'conflict'
  return bound.status === 'active' ? 'bound' : 'ineligible'
}
