import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { assertReproduced, loadCore } from './core-load'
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

  it('retains the attachment at the personal session expiry boundary without admitting it', async () => {
    const f = setup()
    f.sqlite.exec(DELEGATION_ROWS)
    const { now } = f.sqlite
      .prepare("SELECT cast(round(unixepoch('subsec') * 1000) as integer) AS now")
      .get() as { now: number }
    f.sqlite.prepare('UPDATE session SET expires_at = ?').run(now)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    onTestFinished(() => clock.mockRestore())
    const snapshot = await f.load()
    expect(snapshot.identity?.method).toBe('session')
    expect(snapshot.delegation).toMatchObject({
      row: { id: 'representation' },
      eligible: false,
      representation: { endedReason: 'revoked' },
    })
  })

  it('uses the database read time for inactivity even if decoding happens later', async () => {
    const f = setup()
    f.sqlite.exec(
      "UPDATE session SET expires_at = 4102444800000; UPDATE organization_representation_sessions SET expires_at = cast(round(unixepoch('subsec') * 1000) as integer) + 30000",
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60000)
    onTestFinished(() => clock.mockRestore())
    const snapshot = await f.load()
    expect(snapshot.delegation).toMatchObject({
      eligible: true,
      representation: { endedReason: null },
    })
  })

  it('fails closed if a conditional terminal transition loses a concurrent renewal', async () => {
    const f = setup()
    f.sqlite.exec('UPDATE organization_representation_sessions SET expires_at = 1')
    const db = {
      ...f.writableDb,
      batch: async (statements: unknown[]) => {
        const result = await f.writableDb.batch?.(statements)
        f.sqlite.exec('UPDATE organization_representation_sessions SET expires_at = 4102444800000')
        return result
      },
    }
    await expect(
      loadCore({
        db: () => db,
        cookie: f.cookie,
        impersonation: true,
        organizationRepresentationAppId: 'app-a',
      }),
    ).rejects.toMatchObject({ status: 503 })
    expect(
      f.sqlite.prepare('SELECT ended_reason FROM organization_representation_sessions').get(),
    ).toEqual({ ended_reason: null })
  })

  it('reproduces authorization across timer renewal but not revocation or identity change', async () => {
    const f = setup()
    const first = await f.load()
    f.sqlite.exec('UPDATE organization_representation_sessions SET expires_at = expires_at + 1000')
    const renewed = await f.load()
    expect(() => assertReproduced(first, renewed)).not.toThrow()
    f.sqlite.exec("UPDATE organization_representation_sessions SET ended_reason = 'revoked'")
    const revoked = await f.load()
    expect(() => assertReproduced(first, revoked)).toThrow()
    if (!renewed.identity) throw new Error('expected session identity')
    const changed = { ...renewed, identity: { ...renewed.identity, subject: 'other' } }
    expect(() => assertReproduced(first, changed)).toThrow()
  })

  it('rejects malformed live facts rather than admitting them', async () => {
    const f = setup()
    f.sqlite.exec("UPDATE organization_representation_sessions SET expires_at = 'bad'")
    await expect(f.load()).rejects.toMatchObject({ status: 503 })
  })
})
