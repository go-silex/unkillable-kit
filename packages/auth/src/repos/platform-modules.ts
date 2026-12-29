import { and, eq } from 'drizzle-orm'
import { organizationModules, platformModules } from '../tenancy-schema'
import type { KitRepoDb } from './db-type'

type Db = KitRepoDb
type PlatformModuleRow = typeof platformModules.$inferSelect
type OrgModuleRow = typeof organizationModules.$inferSelect

export async function listPlatformModules(db: Db) {
  return db.select().from(platformModules)
}

export async function getPlatformModule(db: Db, moduleId: string) {
  const rows = await db
    .select()
    .from(platformModules)
    .where(eq(platformModules.moduleId, moduleId))
    .limit(1)
  return rows[0] ?? null
}

/** Initialize missing catalogue rows without changing an existing Deployment setting. */
export async function insertMissingPlatformModules(db: Db, rows: PlatformModuleRow[]) {
  await db
    .insert(platformModules)
    .values(rows)
    .onConflictDoNothing({
      target: platformModules.moduleId,
    })
    .run()
}

export async function upsertPlatformModule(
  db: Db,
  row: Pick<PlatformModuleRow, 'moduleId' | 'available' | 'updatedAt'> &
    Partial<Pick<PlatformModuleRow, 'configJson'>>,
) {
  await db
    .insert(platformModules)
    .values({
      moduleId: row.moduleId,
      available: row.available,
      configJson: row.configJson ?? null,
      updatedAt: row.updatedAt,
    })
    .onConflictDoUpdate({
      target: platformModules.moduleId,
      set: {
        available: row.available,
        configJson: row.configJson ?? null,
        updatedAt: row.updatedAt,
      },
    })
    .run()
}

export async function setPlatformAvailable(
  db: Db,
  moduleId: string,
  available: boolean,
  updatedAt: number,
) {
  await db
    .update(platformModules)
    .set({ available, updatedAt })
    .where(eq(platformModules.moduleId, moduleId))
}

export async function setPlatformConfig(
  db: Db,
  moduleId: string,
  configJson: string,
  updatedAt: number,
) {
  await db
    .update(platformModules)
    .set({ configJson, updatedAt })
    .where(eq(platformModules.moduleId, moduleId))
}

export async function listOrgModules(db: Db, organizationId: string) {
  return db
    .select()
    .from(organizationModules)
    .where(eq(organizationModules.organizationId, organizationId))
}

export async function hasEffectiveOrgModule(db: Db, organizationId: string, moduleId: string) {
  const rows = await db
    .select({ moduleId: organizationModules.moduleId })
    .from(organizationModules)
    .innerJoin(platformModules, eq(platformModules.moduleId, organizationModules.moduleId))
    .where(
      and(
        eq(organizationModules.organizationId, organizationId),
        eq(organizationModules.moduleId, moduleId),
        eq(organizationModules.enabled, true),
        eq(platformModules.available, true),
      ),
    )
    .limit(1)
  return rows.length !== 0
}

export async function getOrgModule(db: Db, organizationId: string, moduleId: string) {
  const rows = await db
    .select()
    .from(organizationModules)
    .where(
      and(
        eq(organizationModules.organizationId, organizationId),
        eq(organizationModules.moduleId, moduleId),
      ),
    )
    .limit(1)
  return rows[0] ?? null
}

export async function upsertOrgModule(
  db: Db,
  row: Pick<OrgModuleRow, 'organizationId' | 'moduleId' | 'enabled' | 'updatedAt'> &
    /** Only updated when provided (avoid clobber on enable-only PATCH). */
    Partial<Pick<OrgModuleRow, 'locked' | 'configJson'>>,
) {
  await db
    .insert(organizationModules)
    .values({
      organizationId: row.organizationId,
      moduleId: row.moduleId,
      enabled: row.enabled,
      locked: row.locked ?? false,
      configJson: row.configJson ?? null,
      updatedAt: row.updatedAt,
    })
    .onConflictDoUpdate({
      target: [organizationModules.organizationId, organizationModules.moduleId],
      set: {
        enabled: row.enabled,
        locked: row.locked,
        configJson: row.configJson,
        updatedAt: row.updatedAt,
      },
    })
    .run()
}
