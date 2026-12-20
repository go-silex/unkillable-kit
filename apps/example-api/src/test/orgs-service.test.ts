import { baOrganization } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { schema } from '../db/schema'
import { readAdmittedOrganizationDetail } from '../services/orgs'
import { createMemoryEnv } from './memory-env'

async function db() {
  const env = createMemoryEnv({ ENVIRONMENT: 'test' })
  return createDb(env.DB as unknown as D1Database, schema)
}

describe('readAdmittedOrganizationDetail', () => {
  it('returns product columns and keeps admitted kind, status, role and bypass', async () => {
    const database = await db()
    await database.insert(baOrganization).values({
      id: 'org_detail',
      name: 'Detail Co',
      slug: 'detail-co',
      logo: 'https://example.test/logo.png',
      metadata: '{"tier":"synthetic"}',
      createdAt: new Date('2025-07-08T01:02:03.456Z'),
      updatedAt: new Date('2025-07-09T01:02:03.789Z'),
      kind: 'client',
      status: 'active',
    })

    await expect(
      readAdmittedOrganizationDetail(database, {
        id: 'org_detail',
        kind: 'internal',
        status: 'suspended',
        role: 'reader',
        bypass: true,
      }),
    ).resolves.toEqual({
      id: 'org_detail',
      name: 'Detail Co',
      slug: 'detail-co',
      logo: 'https://example.test/logo.png',
      metadata: '{"tier":"synthetic"}',
      createdAt: '2025-07-08T01:02:03.456Z',
      updatedAt: '2025-07-09T01:02:03.789Z',
      kind: 'internal',
      status: 'suspended',
      role: 'reader',
      bypass: true,
    })
  })

  it('returns null updatedAt and refuses a case-different or missing id', async () => {
    const database = await db()
    await database.insert(baOrganization).values({
      id: 'org_detail',
      name: 'Detail Co',
      slug: 'detail-co',
      createdAt: new Date('2025-07-08T01:02:03.456Z'),
      updatedAt: null,
    })

    await expect(
      readAdmittedOrganizationDetail(database, {
        id: 'org_detail',
        kind: 'client',
        status: 'active',
        role: null,
        bypass: false,
      }),
    ).resolves.toMatchObject({ updatedAt: null, role: null })
    await expect(
      readAdmittedOrganizationDetail(database, {
        id: 'ORG_DETAIL',
        kind: 'client',
        status: 'active',
        role: 'owner',
        bypass: false,
      }),
    ).rejects.toThrow('Admitted organization detail missing')
    await expect(
      readAdmittedOrganizationDetail(database, {
        id: 'org_missing',
        kind: 'client',
        status: 'active',
        role: 'owner',
        bypass: false,
      }),
    ).rejects.toThrow('Admitted organization detail missing')
  })
})
