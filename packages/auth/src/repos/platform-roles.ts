import { eq, inArray } from 'drizzle-orm'
import { isPlatformRole, type PlatformRole } from '../org-roles'
import { userPlatformRoles } from '../tenancy-schema'
import type { KitRepoDb } from './db-type'

type Db = KitRepoDb

export async function getPlatformRole(db: Db, userId: string): Promise<PlatformRole | null> {
  const rows = await db
    .select()
    .from(userPlatformRoles)
    .where(eq(userPlatformRoles.userId, userId))
    .limit(1)
  const role = rows[0]?.role ?? ''
  return isPlatformRole(role) ? role : null
}

/** Batch platform roles for a set of user ids (avoids N+1 on admin directory). */
export async function getPlatformRolesForUsers(
  db: Db,
  userIds: string[],
): Promise<Map<string, PlatformRole>> {
  const out = new Map<string, PlatformRole>()
  if (userIds.length === 0) return out
  const rows = await db
    .select()
    .from(userPlatformRoles)
    .where(inArray(userPlatformRoles.userId, userIds))
  for (const row of rows) {
    if (isPlatformRole(row.role)) out.set(row.userId, row.role)
  }
  return out
}

export async function setPlatformRole(
  db: Db,
  userId: string,
  role: PlatformRole,
  updatedAt = Date.now(),
): Promise<void> {
  await db
    .insert(userPlatformRoles)
    .values({ userId, role, updatedAt })
    .onConflictDoUpdate({
      target: userPlatformRoles.userId,
      set: { role, updatedAt },
    })
    .run()
}
