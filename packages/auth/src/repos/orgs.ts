import { baMember, baOrganization } from '@kit/auth/schema'
import { D1_IN_ARRAY_CHUNK, mapInChunks } from '@kit/db'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { ModuleAccess } from '../module-grants'
import {
  isPlatformRole,
  ORG_ROLE_KEYS,
  type OrgContextRecord,
  type OrgKind,
  type OrgRoleKey,
  type OrgStatus,
} from '../org-roles'
import {
  organizationModules,
  organizationRoleModuleGrants,
  organizationRoles,
  platformModules,
  userPlatformRoles,
} from '../tenancy-schema'
import type { KitRepoDb } from './db-type'

type Db = KitRepoDb

export async function findOrgContext(
  db: Db,
  orgId: string,
  subject: string,
): Promise<OrgContextRecord | null> {
  const rows = await db
    .select({
      status: baOrganization.status,
      membershipRole: baMember.role,
      platformRole: userPlatformRoles.role,
    })
    .from(baOrganization)
    .leftJoin(
      baMember,
      and(eq(baMember.organizationId, baOrganization.id), eq(baMember.userId, subject)),
    )
    .leftJoin(userPlatformRoles, eq(userPlatformRoles.userId, subject))
    .where(eq(baOrganization.id, orgId))
    .limit(1)
  const row = rows[0]
  if (!row) return null
  return {
    status: row.status,
    membershipRole: row.membershipRole,
    platformRole: row.platformRole && isPlatformRole(row.platformRole) ? row.platformRole : null,
  }
}

export async function findOrgById(db: Db, orgId: string) {
  const rows = await db.select().from(baOrganization).where(eq(baOrganization.id, orgId)).limit(1)
  return rows[0] ?? null
}

export async function findOrgBySlug(db: Db, slug: string) {
  const rows = await db.select().from(baOrganization).where(eq(baOrganization.slug, slug)).limit(1)
  return rows[0] ?? null
}

export async function listMembershipsForUser(db: Db, userId: string) {
  return db
    .select({
      memberId: baMember.id,
      role: baMember.role,
      organizationId: baMember.organizationId,
      orgName: baOrganization.name,
      orgSlug: baOrganization.slug,
      orgKind: baOrganization.kind,
      orgStatus: baOrganization.status,
    })
    .from(baMember)
    .innerJoin(baOrganization, eq(baMember.organizationId, baOrganization.id))
    .where(eq(baMember.userId, userId))
}

export async function findMembership(db: Db, orgId: string, userId: string) {
  const rows = await db
    .select()
    .from(baMember)
    .where(and(eq(baMember.organizationId, orgId), eq(baMember.userId, userId)))
    .limit(1)
  return rows[0] ?? null
}

export async function listMembers(db: Db, orgId: string) {
  return db.select().from(baMember).where(eq(baMember.organizationId, orgId))
}

/** The ids among `userIds` that are members of `orgId` (chunked for the D1 bind limit). */
export async function filterMemberUserIds(db: Db, orgId: string, userIds: string[]) {
  const rows = await mapInChunks(userIds, D1_IN_ARRAY_CHUNK, (chunk) =>
    db
      .select({ userId: baMember.userId })
      .from(baMember)
      .where(and(eq(baMember.organizationId, orgId), inArray(baMember.userId, chunk))),
  )
  return rows.map((row) => row.userId)
}

/** Membership roles for the requested users in one organization, bounded by the D1 bind limit. */
export async function listMembershipRoles(db: Db, orgId: string, userIds: readonly string[]) {
  return mapInChunks(userIds, D1_IN_ARRAY_CHUNK, (chunk) =>
    db
      .select({ userId: baMember.userId, role: baMember.role })
      .from(baMember)
      .where(and(eq(baMember.organizationId, orgId), inArray(baMember.userId, chunk))),
  )
}

/**
 * Members of these orgs (staff directory scope).
 * Chunked for the D1 bind limit. Repeated ids are one set, so a repeat
 * split across chunks does not duplicate rows.
 */
export async function listMembersInOrgs(db: Db, orgIds: string[]) {
  const unique = [...new Set(orgIds)]
  return mapInChunks(unique, D1_IN_ARRAY_CHUNK, (chunk) =>
    db.select().from(baMember).where(inArray(baMember.organizationId, chunk)),
  )
}

export async function listAllOrgs(db: Db) {
  return db.select().from(baOrganization)
}

type OrganizationRow = {
  id: string
  name: string
  slug: string
  kind: OrgKind
  status: OrgStatus
  createdAt: Date
}

function organizationInsert(db: Db, row: OrganizationRow) {
  return db.insert(baOrganization).values({
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: row.kind,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.createdAt,
  })
}

export async function insertOrganization(db: Db, row: OrganizationRow) {
  await organizationInsert(db, row)
}

/** Provision a new Organization in one D1 transaction. The caller supplies its Module grant policy. */
export async function provisionOrganization(
  db: Db,
  org: OrganizationRow,
  owner: { memberId: string; userId: string },
  defaults: {
    names: Readonly<Record<OrgRoleKey, string>>
    moduleIds: readonly string[]
    access(key: OrgRoleKey, moduleId: string): ModuleAccess
  },
): Promise<void> {
  const createdAt = org.createdAt.getTime()
  const roles = ORG_ROLE_KEYS.map((key) => ({
    id: `role_${crypto.randomUUID().replace(/-/g, '')}`,
    organizationId: org.id,
    key,
    name: defaults.names[key],
    isSystem: true,
    createdAt,
  }))
  const grants = roles.flatMap(({ id, key }) =>
    defaults.moduleIds.map((moduleId) => ({
      roleId: id,
      moduleId,
      access: defaults.access(key, moduleId),
    })),
  )
  const grantInserts = []
  // Each row binds three parameters. Keep each statement below D1's 100-parameter limit.
  const grantsPerInsert = 30
  for (let i = 0; i < grants.length; i += grantsPerInsert) {
    grantInserts.push(
      db.insert(organizationRoleModuleGrants).values(grants.slice(i, i + grantsPerInsert)),
    )
  }

  await db.batch([
    organizationInsert(db, org),
    db.insert(baMember).values({
      id: owner.memberId,
      organizationId: org.id,
      userId: owner.userId,
      role: 'owner',
      createdAt: org.createdAt,
    }),
    // Read availability inside the same transaction, not from a preflight snapshot.
    db.insert(organizationModules).select(
      db
        .select({
          organizationId: sql<string>`${org.id}`.as('organization_id'),
          moduleId: platformModules.moduleId,
          enabled: sql<boolean>`0`.as('enabled'),
          locked: sql<boolean>`0`.as('locked'),
          configJson: sql<null>`null`.as('config_json'),
          updatedAt: sql<number>`${createdAt}`.as('updated_at'),
        })
        .from(platformModules)
        .where(eq(platformModules.available, true)),
    ),
    db.insert(organizationRoles).values(roles),
    ...grantInserts,
  ])
}

export async function insertMember(
  db: Db,
  row: {
    id: string
    organizationId: string
    userId: string
    role: string
    createdAt: Date
  },
) {
  await db.insert(baMember).values(row)
}
