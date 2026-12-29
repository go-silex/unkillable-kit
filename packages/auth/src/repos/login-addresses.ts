/**
 * Read-only server checks over the opt-in `login_addresses` schema set (ADR-0031 D6, D9, D10).
 *
 * They are functions over the App's D1, not HTTP routes, and list no other User's addresses. Each
 * throws when the store cannot be read, including before the set is applied: an App must never read
 * a failure as a free address. The answer grants nothing; the App decides what it means.
 */
import { and, asc, eq, sql } from 'drizzle-orm'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { baUser } from '../better-auth-schema'
import { type LoginAddressKind, loginAddress, loginAddressKey } from '../login-addresses/schema'
import type { KitRepoDb } from './db-type'

export type { LoginAddressKind }

/** How an address is held. `verified: false` is an unverified primary: reserved, not verified control. */
export type LoginAddressHolding = { kind: LoginAddressKind; verified: boolean }

export type LoginAddressHolder = LoginAddressHolding & { userId: string }

/** A User's own addresses, normalized. The primary carries `user.emailVerified`; secondaries are verified. */
export type UserLoginAddresses = {
  primary: { address: string; verified: boolean }
  secondaries: { address: string }[]
}

const holding = {
  userId: loginAddress.userId,
  kind: loginAddress.kind,
  primaryVerified: baUser.emailVerified,
}

/**
 * Drizzle's query error quotes the bound address in its message and params; an error never names
 * an address (ADR-0031 D10). The driver error it wraps carries no parameter and stays the cause.
 */
async function readByAddress<T>(read: PromiseLike<T>): Promise<T> {
  try {
    return await read
  } catch (error) {
    throw new Error('login address store unavailable', {
      cause: error instanceof DrizzleQueryError ? error.cause : error,
    })
  }
}

/** The User holding `address`, as primary or secondary, verified or reserved; `null` when nobody does. */
export async function findLoginAddressHolder(
  db: KitRepoDb,
  address: string,
): Promise<LoginAddressHolder | null> {
  const key = loginAddressKey(address)
  // An address the store refuses is held by nobody; the store is still read, so a missing set throws.
  const [row] = await readByAddress(
    db
      .select(holding)
      .from(loginAddress)
      .innerJoin(baUser, eq(baUser.id, loginAddress.userId))
      .where(key === null ? sql`0` : eq(loginAddress.address, key))
      .limit(1),
  )
  if (!row) return null
  return {
    userId: row.userId,
    kind: row.kind,
    verified: row.kind === 'secondary' || row.primaryVerified,
  }
}

/** Whether `userId` holds `address`, and how; `null` when it does not, even if another User does. */
export async function userLoginAddress(
  db: KitRepoDb,
  userId: string,
  address: string,
): Promise<LoginAddressHolding | null> {
  const key = loginAddressKey(address)
  const [row] = await readByAddress(
    db
      .select(holding)
      .from(loginAddress)
      .innerJoin(baUser, eq(baUser.id, loginAddress.userId))
      .where(
        key === null ? sql`0` : and(eq(loginAddress.address, key), eq(loginAddress.userId, userId)),
      )
      .limit(1),
  )
  if (!row) return null
  return { kind: row.kind, verified: row.kind === 'secondary' || row.primaryVerified }
}

/**
 * Owner-scoped read: the addresses of `userId` only, or `null` for an unknown User. Pass the
 * signed-in holder's own id; this function does not authorize the caller.
 */
export async function listUserLoginAddresses(
  db: KitRepoDb,
  userId: string,
): Promise<UserLoginAddresses | null> {
  const rows = await db
    .select({ address: loginAddress.address, ...holding })
    .from(loginAddress)
    .innerJoin(baUser, eq(baUser.id, loginAddress.userId))
    .where(eq(loginAddress.userId, userId))
    .orderBy(asc(loginAddress.createdAt), asc(loginAddress.address))
  const primary = rows.find((row) => row.kind === 'primary')
  if (!primary) return null
  return {
    primary: { address: primary.address, verified: primary.primaryVerified },
    secondaries: rows.filter((row) => row.kind === 'secondary').map(({ address }) => ({ address })),
  }
}

/**
 * Adoption check, counts only (ADR-0031 D9 step 1). One row: normalized addresses shared by several
 * primaries, the Users holding them, and Users whose primary is outside the supported set (printable
 * ASCII once trimmed, checked before lower-casing; GLOB stops at NUL, so NUL is checked apart). It
 * reads `user` only, runs before the set is applied and prints neither addresses nor User ids. All
 * zero: the migration's preflight passes.
 */
export const loginAddressAdoptionCountsSql = `WITH trimmed AS (
  SELECT trim(email, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) AS address
  FROM "user"
), colliding AS (
  SELECT count(*) AS users FROM trimmed GROUP BY lower(address) HAVING count(*) > 1
)
SELECT
  (SELECT count(*) FROM colliding) AS colliding_addresses,
  (SELECT coalesce(sum(users), 0) FROM colliding) AS colliding_users,
  (SELECT count(*) FROM trimmed WHERE address GLOB '*[^ -~]*' OR instr(address, char(0)) > 0) AS unsupported_users`

/**
 * The same check naming User ids, never addresses: one row per colliding address
 * (`reason = 'collision'`) and one for unsupported primaries (`reason = 'unsupported'`), each with
 * a JSON array of User ids. No row: the migration's preflight passes.
 */
export const loginAddressAdoptionUserIdsSql = `WITH trimmed AS (
  SELECT id, trim(email, char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)) AS address
  FROM "user"
)
SELECT 'collision' AS reason, json_group_array(id) AS user_ids
FROM trimmed GROUP BY lower(address) HAVING count(*) > 1
UNION ALL
SELECT 'unsupported', json_group_array(id) FROM trimmed
WHERE address GLOB '*[^ -~]*' OR instr(address, char(0)) > 0
HAVING count(*) > 0`

export type LoginAddressAdoptionCounts = {
  collidingAddresses: number
  collidingUsers: number
  unsupportedUsers: number
}

export type LoginAddressAdoptionConflicts = {
  /** Groups of User ids whose primaries normalize to one address; each group sorted. */
  collisions: string[][]
  /** Users whose primary the store refuses, sorted. */
  unsupported: string[]
}

export async function countLoginAddressAdoptionConflicts(
  db: KitRepoDb,
): Promise<LoginAddressAdoptionCounts> {
  const [row] = await db.all<{
    colliding_addresses: number
    colliding_users: number
    unsupported_users: number
  }>(sql.raw(loginAddressAdoptionCountsSql))
  if (!row) throw new Error('login address adoption check returned no row')
  return {
    collidingAddresses: row.colliding_addresses,
    collidingUsers: row.colliding_users,
    unsupportedUsers: row.unsupported_users,
  }
}

export async function findLoginAddressAdoptionConflicts(
  db: KitRepoDb,
): Promise<LoginAddressAdoptionConflicts> {
  const rows = await db.all<{ reason: 'collision' | 'unsupported'; user_ids: string }>(
    sql.raw(loginAddressAdoptionUserIdsSql),
  )
  const groups = rows.map((row) => ({
    reason: row.reason,
    ids: (JSON.parse(row.user_ids) as string[]).sort(),
  }))
  return {
    collisions: groups
      .filter((group) => group.reason === 'collision')
      .map((group) => group.ids)
      .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    unsupported: groups.find((group) => group.reason === 'unsupported')?.ids ?? [],
  }
}
