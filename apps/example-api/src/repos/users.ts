import { resetPasswordIdentifier } from '@kit/auth/factory'
import { baAccount, baMember, baUser, baVerification } from '@kit/auth/schema'
import { and, desc, eq, like, lt, or, sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { type schema, userPlatformRoles } from '../db/schema'

type Db = DrizzleD1Database<typeof schema>

/** BA user row by id (session subject). */
export async function findBaUserById(db: Db, userId: string) {
  const rows = await db.select().from(baUser).where(eq(baUser.id, userId)).limit(1)
  return rows[0] ?? null
}

/** Insert BA user + credential account (seed / admin provision path). */
export async function insertBaUserWithCredential(
  db: Db,
  row: {
    id: string
    email: string
    name: string
    passwordHash: string
    now: Date
  },
) {
  const now = row.now
  await db.insert(baUser).values({
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  })
  await db.insert(baAccount).values({
    id: `acc_${row.id}`,
    accountId: row.id,
    providerId: 'credential',
    issuer: 'local:credential',
    userId: row.id,
    password: row.passwordHash,
    createdAt: now,
    updatedAt: now,
  })
}

export type ListBaUsersOpts = {
  q?: string
  /** Public page size +1 sentinel already applied by caller. */
  limit?: number
  /** Opaque keyset (epoch ms + id). Scope/search predicates compose in the same WHERE. */
  cursor?: { createdAt: number; id: string }
  /**
   * When set (including empty), only these user ids — scope before the keyset page.
   * One JSON bind, so cardinality cannot split ORDER BY/LIMIT.
   */
  userIds?: string[]
}

/** List BA users (newest first). Optional email/name `q` and/or id allowlist. */
export async function listBaUsers(db: Db, opts?: ListBaUsersOpts) {
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 101)
  const q = opts?.q?.trim()
  const userIds = opts?.userIds
  const cursor = opts?.cursor

  if (userIds && userIds.length === 0) {
    return []
  }

  const filters = []
  if (userIds) {
    // One bound JSON list: a per-id IN exceeds D1's param cap, and a chunked LIMIT splits the page.
    filters.push(sql`${baUser.id} IN (SELECT value FROM json_each(${JSON.stringify(userIds)}))`)
  }
  if (q) {
    const pattern = `%${q}%`
    filters.push(or(like(baUser.email, pattern), like(baUser.name, pattern)))
  }
  if (cursor) {
    const cursorDate = new Date(cursor.createdAt)
    filters.push(
      or(
        lt(baUser.createdAt, cursorDate),
        and(eq(baUser.createdAt, cursorDate), lt(baUser.id, cursor.id)),
      ),
    )
  }
  return db
    .select({
      id: baUser.id,
      email: baUser.email,
      name: baUser.name,
      emailVerified: baUser.emailVerified,
      createdAt: baUser.createdAt,
    })
    .from(baUser)
    .where(and(...filters))
    .orderBy(desc(baUser.createdAt), desc(baUser.id))
    .limit(limit)
}

/** Mint a BA-compatible reset-password verification record for the supplied token. */
export async function insertResetPasswordToken(
  db: Db,
  input: { userId: string; token: string; expiresAt: Date; now: Date },
) {
  const now = input.now
  await db.insert(baVerification).values({
    id: `ver_${crypto.randomUUID().replace(/-/g, '')}`,
    identifier: await resetPasswordIdentifier(input.token),
    value: input.userId,
    expiresAt: input.expiresAt,
    createdAt: now,
    updatedAt: now,
  })
}

/** Delete verification rows for a user (value = userId). */
export async function deleteVerificationsForUser(db: Db, userId: string) {
  await db.delete(baVerification).where(eq(baVerification.value, userId))
}

/**
 * Compensate a failed provision: members → platform role → verification → account → user.
 * Best-effort ordered deletes (D1 has no multi-statement TX).
 */
export async function deleteBaUserCascade(db: Db, userId: string) {
  await db.delete(baMember).where(eq(baMember.userId, userId))
  await db.delete(userPlatformRoles).where(eq(userPlatformRoles.userId, userId))
  await deleteVerificationsForUser(db, userId)
  await db.delete(baAccount).where(eq(baAccount.userId, userId))
  await db.delete(baUser).where(eq(baUser.id, userId))
}

/** Member of this Organization only. A user of another Organization is not returned. */
export async function findOrgMemberUser(db: Db, orgId: string, userId: string) {
  const rows = await db
    .select({
      id: baUser.id,
      email: baUser.email,
      emailVerified: baUser.emailVerified,
      name: baUser.name,
    })
    .from(baMember)
    .innerJoin(baUser, eq(baMember.userId, baUser.id))
    .where(
      and(
        eq(baMember.organizationId, orgId),
        eq(baMember.userId, userId),
        eq(baUser.disabled, false),
      ),
    )
    .limit(1)
  const row = rows[0]
  return row?.id === userId ? row : null
}
