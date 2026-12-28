import { D1_IN_ARRAY_CHUNK } from '@kit/db'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createMemoryD1 } from './memory-d1'
import {
  filterMemberUserIds,
  findMembership,
  findOrgById,
  findOrgBySlug,
  insertMember,
  insertOrganization,
  listAllOrgs,
  listMembers,
  listMembershipRoles,
  listMembershipsForUser,
  listMembersInOrgs,
} from './orgs'

const createdAt = new Date(0)

async function seedAcme(db: ReturnType<typeof createMemoryD1>) {
  await insertOrganization(db, {
    id: 'org-a',
    name: 'Acme',
    slug: 'acme',
    kind: 'internal',
    status: 'active',
    createdAt,
  })
}

describe('auth orgs repo', () => {
  it('looks up org and membership by ids', async () => {
    const db = createMemoryD1()
    await seedAcme(db)
    const org = await findOrgById(db, 'org-a')
    expect(org).toMatchObject({
      id: 'org-a',
      name: 'Acme',
      slug: 'acme',
      kind: 'internal',
      status: 'active',
    })
    expect(await findOrgById(db, 'org-b')).toBeNull()
    expect(await findMembership(db, 'org-a', 'user-1')).toBeNull()
    expect(await listMembers(db, 'org-a')).toEqual([])
    expect(await listMembershipsForUser(db, 'user-1')).toEqual([])
    expect(await listMembersInOrgs(db, [])).toEqual([])
  })

  it('inserts org/member and lists remaining queries', async () => {
    const db = createMemoryD1()
    expect(await findOrgBySlug(db, 'acme')).toBeNull()
    expect(await listAllOrgs(db)).toEqual([])
    expect(await listMembersInOrgs(db, ['org-a'])).toEqual([])
    await seedAcme(db)
    expect(await findOrgBySlug(db, 'acme')).toMatchObject({ id: 'org-a', slug: 'acme' })
    expect(await findOrgBySlug(db, 'other')).toBeNull()
    expect(await listAllOrgs(db)).toEqual([expect.objectContaining({ id: 'org-a', slug: 'acme' })])

    await insertMember(db, {
      id: 'm1',
      organizationId: 'org-a',
      userId: 'user-1',
      role: 'admin',
      createdAt,
    })
    expect(await findMembership(db, 'org-a', 'user-1')).toMatchObject({
      id: 'm1',
      organizationId: 'org-a',
      userId: 'user-1',
      role: 'admin',
    })
    expect(await findMembership(db, 'org-b', 'user-1')).toBeNull()
    expect(await listMembers(db, 'org-a')).toEqual([
      expect.objectContaining({ id: 'm1', organizationId: 'org-a', userId: 'user-1' }),
    ])
    expect(await listMembers(db, 'org-b')).toEqual([])
    expect(await listMembershipsForUser(db, 'user-1')).toEqual([
      expect.objectContaining({
        memberId: 'm1',
        role: 'admin',
        organizationId: 'org-a',
        orgName: 'Acme',
        orgSlug: 'acme',
        orgKind: 'internal',
        orgStatus: 'active',
      }),
    ])
    expect(await listMembersInOrgs(db, ['org-a'])).toEqual([
      expect.objectContaining({ id: 'm1', organizationId: 'org-a' }),
    ])
    expect(await listMembersInOrgs(db, ['org-b'])).toEqual([])
  })

  it('filterMemberUserIds keeps only members of that org, across D1 bind chunks', async () => {
    const db = createMemoryD1()
    await seedAcme(db)
    await insertOrganization(db, {
      id: 'org-b',
      name: 'Beta',
      slug: 'beta',
      kind: 'internal',
      status: 'active',
      createdAt,
    })
    const member = (id: string, organizationId: string, userId: string) =>
      insertMember(db, { id, organizationId, userId, role: 'member', createdAt })
    await member('m-a1', 'org-a', 'user-1')
    await member('m-b1', 'org-b', 'user-2')
    // 90 members of org-a force a second chunk (chunk size 80).
    const crowd = Array.from({ length: 90 }, (_, i) => `crowd-${i}`)
    for (const [i, userId] of crowd.entries()) await member(`m-c${i}`, 'org-a', userId)

    expect(await filterMemberUserIds(db, 'org-a', [])).toEqual([])
    expect(await filterMemberUserIds(db, 'org-a', ['user-1', 'user-2', 'nobody'])).toEqual([
      'user-1',
    ])
    expect(await filterMemberUserIds(db, 'org-b', ['user-1', 'user-2'])).toEqual(['user-2'])
    expect(await filterMemberUserIds(db, 'org-a', [...crowd, 'user-2'])).toHaveLength(90)
    expect(await listMembershipRoles(db, 'org-a', [])).toEqual([])
    const roles = await listMembershipRoles(db, 'org-a', [...crowd, 'user-2', 'nobody'])
    expect(roles).toHaveLength(90)
    expect(new Map(roles.map(({ userId, role }) => [userId, role]))).toEqual(
      new Map(crowd.map((userId) => [userId, 'member'])),
    )
    expect(await listMembershipRoles(db, 'org-b', ['user-1', 'user-2'])).toEqual([
      { userId: 'user-2', role: 'member' },
    ])
  })

  it('listMembersInOrgs chunks past the D1 bind limit and keeps IN set semantics', async () => {
    const sqlite = new Database(':memory:')
    const boundParams: number[] = []
    const { d1, close } = createMigratedSqliteD1(sqlite, onTestFinished, {
      onBind(parameterCount) {
        if (parameterCount > 100) {
          throw new Error(`D1 bound parameter limit exceeded: ${parameterCount}`)
        }
        boundParams.push(parameterCount)
      },
    })
    sqlite.pragma('foreign_keys = OFF')
    const db = createMemoryD1(Object.assign(d1, { close }) as never)
    const orgIds = Array.from({ length: 101 }, (_, i) => `org-${i}`)
    for (const [i, orgId] of orgIds.entries()) {
      await insertOrganization(db, {
        id: orgId,
        name: orgId,
        slug: orgId,
        kind: 'internal',
        status: 'active',
        createdAt,
      })
      await insertMember(db, {
        id: `m-${i}`,
        organizationId: orgId,
        userId: `user-${i}`,
        role: 'member',
        createdAt,
      })
    }
    await insertOrganization(db, {
      id: 'org-hidden',
      name: 'Hidden',
      slug: 'hidden',
      kind: 'internal',
      status: 'active',
      createdAt,
    })
    await insertMember(db, {
      id: 'm-hidden',
      organizationId: 'org-hidden',
      userId: 'user-hidden',
      role: 'member',
      createdAt,
    })

    boundParams.length = 0
    expect(await listMembersInOrgs(db, [])).toEqual([])
    expect(boundParams).toEqual([])
    expect((await listMembersInOrgs(db, ['org-0', 'org-0'])).map((row) => row.userId)).toEqual([
      'user-0',
    ])

    boundParams.length = 0
    const rows = await listMembersInOrgs(db, [...orgIds, orgIds[0]!, orgIds[80]!])
    expect(rows.map((row) => row.userId).sort()).toEqual(orgIds.map((_, i) => `user-${i}`).sort())
    expect(rows.some((row) => row.userId === 'user-hidden')).toBe(false)
    expect(boundParams.reduce((sum, count) => sum + count, 0)).toBe(orgIds.length)
    expect(Math.max(...boundParams)).toBeLessThanOrEqual(D1_IN_ARRAY_CHUNK)
    expect(boundParams.length).toBeGreaterThan(1)
  })
})
