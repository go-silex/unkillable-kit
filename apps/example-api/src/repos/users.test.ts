import { baMember, baOrganization, baUser } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { demoItems, schema } from '../db/schema'
import type { KitDb } from '../lib/db-type'
import { listAdminUsers } from '../services/admin-users-list'
import { listItems } from './items'
import { listBaUsers } from './users'

/** D1 rejects a statement with more than 100 bound parameters. */
const D1_MAX_BOUND_PARAMS = 100

function createCountingDb() {
  const sqlite = new Database(':memory:')
  const boundParams: number[] = []
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished, {
    onBind(parameterCount) {
      if (parameterCount > D1_MAX_BOUND_PARAMS) {
        throw new Error(`D1 bound parameter limit exceeded: ${parameterCount}`)
      }
      boundParams.push(parameterCount)
    },
  })
  return { db: createDb(d1 as unknown as D1Database, schema), boundParams }
}

async function insertUser(
  db: KitDb,
  row: { id: string; createdAt: number; name?: string; email?: string },
) {
  const at = new Date(row.createdAt)
  await db.insert(baUser).values({
    id: row.id,
    name: row.name ?? row.id,
    email: row.email ?? `${row.id}@example.test`,
    emailVerified: true,
    createdAt: at,
    updatedAt: at,
  })
}

describe('listBaUsers allowlist', () => {
  it('pages one SQL set when the allowlist exceeds the D1 bind cap', async () => {
    const { db, boundParams } = createCountingDb()
    const crowd = Array.from({ length: 119 }, (_, i) => ({
      id: `u${String(i).padStart(3, '0')}`,
      createdAt: i,
      name: i === 0 ? 'needle' : undefined,
    }))
    for (const user of crowd) await insertUser(db, user)
    await insertUser(db, { id: "o'hara", createdAt: 500 })
    await insertUser(db, { id: 'outsider', createdAt: 9_000, name: 'needle' })

    // Newest id sits past an 80-id chunk: a per-chunk LIMIT 1 would return u079 first.
    const allowlist = [
      ...crowd.slice(0, 90).map((user) => user.id),
      "o'hara",
      ...crowd.slice(90).map((user) => user.id),
      `a"] ) OR 1=1 --`,
      crowd[0]!.id,
    ]
    expect(allowlist.length).toBeGreaterThan(D1_MAX_BOUND_PARAMS)

    boundParams.length = 0
    expect(await listBaUsers(db, { userIds: [] })).toEqual([])
    expect(boundParams).toEqual([])
    expect((await listBaUsers(db, { limit: 1 })).map((row) => row.id)).toEqual(['outsider'])

    boundParams.length = 0
    const page = await listBaUsers(db, { userIds: allowlist, limit: 101 })
    expect(boundParams).toHaveLength(1)
    expect(boundParams[0]).toBeLessThanOrEqual(D1_MAX_BOUND_PARAMS)
    expect(boundParams[0]).toBeLessThan(allowlist.length)
    expect(page.map((row) => row.id)).toEqual(
      ["o'hara", ...crowd.map((user) => user.id).reverse()].slice(0, 101),
    )
    expect(new Set(page.map((row) => row.id)).size).toBe(page.length)

    const next = await listBaUsers(db, {
      userIds: allowlist,
      limit: 1,
      cursor: { createdAt: page[100]!.createdAt.getTime(), id: page[100]!.id },
    })
    expect(next.map((row) => row.id)).toEqual(['u018'])

    boundParams.length = 0
    const found = await listBaUsers(db, { userIds: allowlist, q: 'needle', limit: 10 })
    expect(found.map((row) => row.id)).toEqual(['u000'])
    expect(boundParams).toHaveLength(1)
  })

  it('breaks a createdAt tie by id descending inside the allowlist', async () => {
    const { db } = createCountingDb()
    const at = 1_700_000_000_000
    await insertUser(db, { id: 'm-a', createdAt: at })
    await insertUser(db, { id: 'm-b', createdAt: at })
    await insertUser(db, { id: 'later', createdAt: at + 1 })
    const first = await listBaUsers(db, { userIds: ['m-a', 'm-a', 'm-b'], limit: 1 })
    expect(first.map((row) => row.id)).toEqual(['m-b'])
    const next = await listBaUsers(db, {
      userIds: ['m-b', 'm-a'],
      limit: 1,
      cursor: { createdAt: at, id: 'm-b' },
    })
    expect(next.map((row) => row.id)).toEqual(['m-a'])
  })
})

describe('staff admin directory past the D1 bind cap', () => {
  it('keeps co-member visibility, keyset order and an empty scope', async () => {
    const { db } = createCountingDb()
    const createdAt = new Date(1_700_000_000_000)
    await insertUser(db, { id: 'actor', createdAt: 0 })
    await insertUser(db, { id: 'lonely', createdAt: 1 })
    await insertUser(db, { id: 'outsider', createdAt: 1_000_000 })
    for (let i = 1; i <= 101; i++) {
      const userId = `user-${String(i).padStart(3, '0')}`
      const orgId = `org-${String(i).padStart(3, '0')}`
      await insertUser(db, { id: userId, createdAt: i })
      await db.insert(baOrganization).values({
        id: orgId,
        name: orgId,
        slug: orgId,
        kind: 'internal',
        status: 'active',
        createdAt,
        updatedAt: createdAt,
      })
      await db.insert(baMember).values([
        {
          id: `m-actor-${orgId}`,
          organizationId: orgId,
          userId: 'actor',
          role: 'member',
          createdAt,
        },
        {
          id: `m-${userId}`,
          organizationId: orgId,
          userId,
          role: 'member',
          createdAt,
        },
      ])
    }
    await db.insert(baOrganization).values({
      id: 'org-hidden',
      name: 'Hidden',
      slug: 'hidden',
      kind: 'internal',
      status: 'active',
      createdAt,
      updatedAt: createdAt,
    })
    await db.insert(baMember).values({
      id: 'm-outsider',
      organizationId: 'org-hidden',
      userId: 'outsider',
      role: 'member',
      createdAt,
    })

    const lonely = await listAdminUsers(db, {
      actorUserId: 'lonely',
      actorPlatformRole: 'staff',
      limit: 5,
    })
    expect(lonely).toEqual({ items: [], nextCursor: null })

    const first = await listAdminUsers(db, {
      actorUserId: 'actor',
      actorPlatformRole: 'staff',
      limit: 2,
    })
    expect(first.items.map((item) => item.id)).toEqual(['user-101', 'user-100'])
    expect(first.nextCursor).toEqual(expect.any(String))
    const second = await listAdminUsers(db, {
      actorUserId: 'actor',
      actorPlatformRole: 'staff',
      limit: 2,
      cursor: first.nextCursor,
    })
    expect(second.items.map((item) => item.id)).toEqual(['user-099', 'user-098'])

    const catalogue = await listAdminUsers(db, {
      actorUserId: 'lonely',
      actorPlatformRole: 'super_admin',
      limit: 1,
    })
    expect(catalogue.items.map((item) => item.id)).toEqual(['outsider'])
  })
})

/** Same rows and expected ids for both substring entry points. `out` is outside scope. */
const LITERAL_ROWS = [
  { id: 'out', text: '10%', createdAt: 500 },
  { id: 'plain', text: 'aXb', createdAt: 400 },
  { id: 'pct', text: '10%', createdAt: 300 },
  { id: 'under', text: 'a_b', createdAt: 200 },
  { id: 'bang', text: '!%', createdAt: 100 },
  { id: 'cased', text: 'Alpha', createdAt: 50 },
] as const

const LITERAL_HITS = [
  { q: '_', ids: ['under'] },
  { q: '10%', ids: ['pct'] },
  { q: '!%', ids: ['bang'] },
  { q: 'alpha', ids: ['cased'] },
  { q: '%', ids: ['bang', 'pct'] },
] as const

const IN_SCOPE = ['plain', 'pct', 'under', 'bang', 'cased']

async function seedLiteralRows(db: KitDb) {
  for (const row of LITERAL_ROWS) {
    await insertUser(db, { id: row.id, createdAt: row.createdAt, name: row.text })
    await db.insert(demoItems).values({
      id: row.id,
      subject: row.id === 'out' ? 'other' : 'mine',
      code: `sku-${row.id}`,
      label: row.text,
      description: '',
      active: true,
      createdAt: row.createdAt,
      updatedAt: row.createdAt,
    })
  }
}

function sortedIds(rows: { id: string }[]): string[] {
  return rows.map((row) => row.id).sort()
}

describe('literal substring', () => {
  it('listItems keeps % _ and ! literal inside the subject', async () => {
    const { db } = createCountingDb()
    await seedLiteralRows(db)
    for (const hit of LITERAL_HITS) {
      expect(sortedIds(await listItems(db, 'mine', hit.q))).toEqual([...hit.ids].sort())
    }
    expect(sortedIds(await listItems(db, 'other', '10%'))).toEqual(['out'])
  })

  it('listBaUsers keeps the same hits inside the allowlist and the keyset', async () => {
    const { db } = createCountingDb()
    await seedLiteralRows(db)
    for (const hit of LITERAL_HITS) {
      expect(sortedIds(await listBaUsers(db, { userIds: IN_SCOPE, q: hit.q, limit: 10 }))).toEqual(
        [...hit.ids].sort(),
      )
    }
    const page = await listBaUsers(db, { userIds: IN_SCOPE, q: '%', limit: 1 })
    expect(page.map((row) => row.id)).toEqual(['pct'])
    const next = await listBaUsers(db, {
      userIds: IN_SCOPE,
      q: '%',
      limit: 1,
      cursor: { createdAt: page[0]!.createdAt.getTime(), id: page[0]!.id },
    })
    expect(next.map((row) => row.id)).toEqual(['bang'])
  })
})
