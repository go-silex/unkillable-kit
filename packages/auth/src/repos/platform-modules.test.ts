import { describe, expect, it } from 'vitest'
import { createMemoryD1 } from './memory-d1'
import { getOrgModule, upsertOrgModule } from './platform-modules'

describe('upsertOrgModule', () => {
  it('keeps omitted locked and configJson, and still applies an explicit clear', async () => {
    const db = createMemoryD1()
    await upsertOrgModule(db, {
      organizationId: 'fresh',
      moduleId: 'demo',
      enabled: true,
      updatedAt: 1,
    })
    expect(await getOrgModule(db, 'fresh', 'demo')).toMatchObject({
      enabled: true,
      locked: false,
      configJson: null,
    })

    await upsertOrgModule(db, {
      organizationId: 'org',
      moduleId: 'demo',
      enabled: false,
      locked: true,
      configJson: '{"saved":true}',
      updatedAt: 1,
    })
    await upsertOrgModule(db, {
      organizationId: 'org',
      moduleId: 'demo',
      enabled: true,
      updatedAt: 2,
    })
    expect(await getOrgModule(db, 'org', 'demo')).toMatchObject({
      enabled: true,
      locked: true,
      configJson: '{"saved":true}',
      updatedAt: 2,
    })

    await upsertOrgModule(db, {
      organizationId: 'org',
      moduleId: 'demo',
      enabled: true,
      locked: false,
      configJson: null,
      updatedAt: 3,
    })
    expect(await getOrgModule(db, 'org', 'demo')).toMatchObject({
      enabled: true,
      locked: false,
      configJson: null,
      updatedAt: 3,
    })
  })
})
