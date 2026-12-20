import type { OrgKind } from '@kit/auth'
import * as orgsRepo from '@kit/auth/repos/orgs'
import * as platformRolesRepo from '@kit/auth/repos/platform-roles'
import { assertRateLimit, RATE_LIMIT_MAX_WINDOW_MS } from '@kit/auth/repos/rate-limit'
import { baOrganization } from '@kit/auth/schema'
import { AppError } from '@kit/core'
import { isUniqueConstraintError } from '@kit/db'
import { sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { schema } from '../db/schema'
import { systemRoleDefaults } from './org-roles'

type Db = DrizzleD1Database<typeof schema>

const CREATE_PER_USER_LIMIT = 10

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
}

/**
 * Memberships only (no super_admin catalogue dump).
 * Used by GET /api/me — S1 pin: me.orgs never expands to all orgs.
 */
export async function listMembershipOrgsForSubject(db: Db, subject: string) {
  const memberships = await orgsRepo.listMembershipsForUser(db, subject)
  return memberships.map((m) => ({
    id: m.organizationId,
    name: m.orgName,
    slug: m.orgSlug,
    kind: m.orgKind as 'client' | 'internal',
    status: m.orgStatus as 'active' | 'suspended' | 'archived',
    role: m.role as 'owner' | 'admin' | 'member' | 'reader',
  }))
}

/**
 * Orgs the subject may list on GET /api/orgs:
 * - super_admin → full catalogue (role null when not a member)
 * - everyone else → memberships only
 */
export async function listOrgsForSubject(db: Db, subject: string) {
  const platformRole = await platformRolesRepo.getPlatformRole(db, subject)
  if (platformRole === 'super_admin') {
    const all = await orgsRepo.listAllOrgs(db)
    const memberships = await orgsRepo.listMembershipsForUser(db, subject)
    const roleByOrg = new Map(memberships.map((m) => [m.organizationId, m.role]))
    return all.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      kind: o.kind,
      status: o.status,
      role: (roleByOrg.get(o.id) ?? null) as string | null,
    }))
  }
  return listMembershipOrgsForSubject(db, subject)
}

export async function createOrganization(
  db: Db,
  input: {
    name: string
    slug?: string
    kind?: OrgKind
    ownerUserId: string
  },
) {
  const name = input.name.trim()
  if (!name) {
    throw AppError.fieldErrors('name is required', { name: ['name is required'] })
  }
  const slug = slugify(input.slug?.trim() || name)
  if (!slug) {
    throw AppError.fieldErrors('slug is required', { slug: ['slug is required'] })
  }
  const duplicateSlugMessage = 'Organization slug already exists'
  if (await orgsRepo.findOrgBySlug(db, slug)) throw AppError.conflict(duplicateSlugMessage)
  await assertRateLimit(
    db,
    `org-create:${input.ownerUserId}`,
    CREATE_PER_USER_LIMIT,
    RATE_LIMIT_MAX_WINDOW_MS,
  )

  const now = new Date()
  const orgId = newId('org')
  const kind = input.kind ?? 'client'
  try {
    await orgsRepo.provisionOrganization(
      db,
      { id: orgId, name, slug, kind, status: 'active', createdAt: now },
      { memberId: newId('mem'), userId: input.ownerUserId },
      systemRoleDefaults,
    )
  } catch (error) {
    // The unique constraint is decisive when another create wins after the slug precheck.
    if (isUniqueConstraintError(error) && (await orgsRepo.findOrgBySlug(db, slug))) {
      throw AppError.conflict(duplicateSlugMessage)
    }
    throw error
  }

  return { id: orgId, name, slug, kind, status: 'active' as const, role: 'owner' as const }
}

export async function listOrgMembers(db: Db, orgId: string) {
  const members = await orgsRepo.listMembers(db, orgId)
  return members.map((m) => ({
    id: m.id,
    userId: m.userId,
    role: m.role,
    createdAt: m.createdAt,
  }))
}

/**
 * Product columns for an Organization the caller was already admitted to.
 * kind, status, role and bypass stay the admitted facts; this read does not rederive them.
 */
export async function readAdmittedOrganizationDetail(
  db: Db,
  admitted: {
    id: string
    kind: string
    status: string
    role: string | null
    bypass: boolean
  },
) {
  const { id, kind, status, role, bypass } = admitted
  const { name, slug, logo, metadata, createdAt, updatedAt } = baOrganization
  const detail = await db
    .select({ name, slug, logo, metadata, createdAt, updatedAt })
    .from(baOrganization)
    .where(
      sql`typeof(${baOrganization.id}) = 'text' and ${baOrganization.id} = ${id} collate binary`,
    )
    .get()
  if (!detail) throw new Error('Admitted organization detail missing')
  return {
    ...detail,
    id,
    kind,
    status,
    role,
    bypass,
    createdAt: detail.createdAt.toISOString(),
    updatedAt: detail.updatedAt?.toISOString() ?? null,
  }
}
