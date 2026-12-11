import { describe, expect, it } from 'vitest'
import { loadCore } from './core-load'
import { DELEGATION_ROWS, fixture } from './load.fixture'

function setup() {
  const f = fixture()
  f.sqlite.exec(
    "UPDATE member SET role = 'owner' WHERE id = 'ma'; INSERT INTO organization_representation_apps VALUES ('app-a', 1, 3600000)",
  )
  f.sqlite
    .prepare(
      "INSERT INTO organization_representation_sessions VALUES ('representation', 'session-id', 'app-a', 'actor', 'target', 'chosen', 'ma', 'mt', 1, ?, 3600000, NULL)",
    )
    .run(Date.now() + 60000)
  const load = (appId = 'app-a', organizationId = 'chosen') =>
    loadCore({
      db: () => f.writableDb,
      cookie: f.cookie,
      impersonation: true,
      modules: true,
      organizationRepresentationAppId: appId,
      organizationId,
    })
  return { ...f, load }
}

describe('live organization representation snapshot', () => {
  it('uses the bound subject and organization, ahead of V1', async () => {
    const f = setup()
    f.sqlite.exec(DELEGATION_ROWS)
    const snapshot = await f.load()
    expect(snapshot.organizationRepresentationEnabled).toBe(true)
    expect(snapshot.delegation).toMatchObject({
      row: { id: 'representation', mode: 'read', subjectUserId: 'target' },
      eligible: true,
      representation: { appId: 'app-a', endedReason: null },
    })
    expect(snapshot.organization?.role).toBe('reader')
    expect(snapshot.modules !== 'disabled' && snapshot.modules.get('calendar')?.access).toBe('read')
    const other = await f.load('app-a', 'other')
    expect(other.organization).toBeNull()
    expect(other.modules !== 'disabled' && other.modules.size).toBe(0)
  })

  it('ignores another App and never reads representation tables without configuration', async () => {
    const f = setup()
    const other = await f.load('app-b')
    expect(other.organizationRepresentationEnabled).toBe(false)
    expect(other.delegation).toBeNull()
    expect(other.organization?.role).toBe('owner')
    f.sqlite.exec(
      'DROP TABLE organization_representation_sessions; DROP TABLE organization_representation_apps',
    )
    const legacy = await loadCore({
      db: () => f.db,
      cookie: f.cookie,
      organizationId: 'chosen',
      modules: true,
    })
    expect(legacy.organization?.role).toBe('owner')
    expect(legacy).not.toHaveProperty('organizationRepresentationEnabled')
  })

  it.each([
    ["UPDATE member SET role = 'member' WHERE id = 'ma'", 'revoked'],
    ["UPDATE member SET id = 'replacement' WHERE id = 'mt'", 'revoked'],
    ["UPDATE member SET role = 'admin' WHERE id = 'mt'", 'revoked'],
    ["INSERT INTO user_platform_roles VALUES ('target', 'unknown')", 'revoked'],
    ["UPDATE user SET disabled = 1 WHERE id = 'target'", 'revoked'],
    ["DELETE FROM user WHERE id = 'target'", 'revoked'],
    ["UPDATE organization SET status = 'suspended' WHERE id = 'chosen'", 'revoked'],
    ['UPDATE organization_representation_apps SET enabled = 0', 'revoked'],
    ['UPDATE organization_representation_sessions SET expires_at = 1', 'expired'],
  ])('retains and durably ends a disqualified attachment: %s', async (change, reason) => {
    const f = setup()
    f.sqlite.exec(change)
    const snapshot = await f.load()
    expect(snapshot.delegation).toMatchObject({
      eligible: false,
      actorProfile: null,
      targetProfile: null,
      representation: { endedReason: reason },
    })
    expect(
      f.sqlite.prepare('SELECT ended_reason FROM organization_representation_sessions').get(),
    ).toEqual({ ended_reason: reason })
  })

  it('rejects malformed live facts rather than admitting them', async () => {
    const f = setup()
    f.sqlite.exec("UPDATE organization_representation_sessions SET expires_at = 'bad'")
    await expect(f.load()).rejects.toMatchObject({ status: 503 })
  })
})
