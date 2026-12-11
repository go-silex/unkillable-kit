import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  findImpersonationSession,
  startImpersonationSession,
  stopImpersonationSession,
} from './impersonation'
import {
  confirmOrganizationRepresentation,
  expireOrganizationRepresentation,
  renewOrganizationRepresentation,
  setOrganizationRepresentationApp,
  startOrganizationRepresentation as startConfirmed,
  stopOrganizationRepresentation,
} from './organization-representation'

async function startOrganizationRepresentation(
  db: Parameters<typeof startConfirmed>[0],
  binding: Parameters<typeof confirmOrganizationRepresentation>[1],
  audit?: Parameters<typeof startConfirmed>[2],
) {
  const confirmationId = await confirmOrganizationRepresentation(db, binding)
  return confirmationId ? startConfirmed(db, { ...binding, confirmationId }, audit) : null
}

const input = {
  appId: 'app-a',
  sessionId: 'session-a',
  actorUserId: 'actor',
  subjectUserId: 'subject',
  organizationId: 'org-a',
}

function setup() {
  const sqlite = new Database(':memory:')
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished)
  const db = drizzle(d1 as Parameters<typeof drizzle>[0])
  sqlite.exec(
    "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('actor', 'Actor', 'actor@example.test', 1, 0, 0), ('subject', 'Subject', 'subject@example.test', 1, 0, 0), ('other', 'Other', 'other@example.test', 1, 0, 0)",
  )
  sqlite.exec(
    "INSERT INTO organization (id, name, slug, created_at) VALUES ('org-a', 'Org A', 'org-a', 0), ('org-b', 'Org B', 'org-b', 0)",
  )
  sqlite.exec(
    "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('actor-a', 'org-a', 'actor', 'owner', 0), ('subject-a', 'org-a', 'subject', 'member', 0), ('actor-b', 'org-b', 'actor', 'admin', 0), ('other-b', 'org-b', 'other', 'member', 0)",
  )
  sqlite.exec(
    "INSERT INTO session (id, token, user_id, active_organization_id, expires_at, created_at, updated_at, credential_generation) VALUES ('session-a', 'token-a', 'actor', 'org-a', 4102444800000, 0, 0, 0)",
  )
  return { sqlite, db }
}

async function active() {
  const fixture = setup()
  await setOrganizationRepresentationApp(fixture.db, input.appId, { enabled: true })
  const representation = await startOrganizationRepresentation(fixture.db, input, {
    requestId: 'request-a',
    ip: '192.0.2.1',
  })
  expect(representation).not.toBeNull()
  if (!representation) throw new Error('representation not started')
  return {
    ...fixture,
    representation,
    key: { appId: input.appId, sessionId: input.sessionId, expectedId: representation.id },
  }
}

const sessionRows = (sqlite: Database.Database) =>
  sqlite.prepare('SELECT * FROM organization_representation_sessions').all()
const journalRows = (sqlite: Database.Database) =>
  sqlite.prepare('SELECT * FROM organization_representation_journal').all()
const auditRows = (sqlite: Database.Database) => sqlite.prepare('SELECT * FROM audit_events').all()

describe('organization representation storage on Kit migrations', () => {
  it('atomically records the bound delegation, attributed audit and subject journal', async () => {
    const { sqlite, representation } = await active()
    expect(representation).toMatchObject({
      ...input,
      actorMemberId: 'actor-a',
      subjectMemberId: 'subject-a',
      inactivityMs: 3600000,
      endedReason: null,
    })
    expect(representation.expiresAt - representation.createdAt).toBe(3600000)
    expect(sessionRows(sqlite)).toHaveLength(1)
    expect(journalRows(sqlite)).toEqual([
      expect.objectContaining({
        delegation_id: representation.id,
        subject_user_id: 'subject',
        actor_user_id: 'actor',
        actor_name: 'Actor',
        started_at: representation.createdAt,
      }),
    ])
    expect(auditRows(sqlite)).toEqual([
      expect.objectContaining({
        action: 'organization_representation.started',
        actor_user_id: 'actor',
        org_id: 'org-a',
        ip: '192.0.2.1',
      }),
    ])
    const audit = auditRows(sqlite)[0] as { meta_json: string }
    expect(JSON.parse(audit.meta_json)).toMatchObject({
      delegationId: representation.id,
      appId: 'app-a',
      requestId: 'request-a',
      mode: 'read',
    })
  })

  it.each([
    [
      'audit',
      "CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'injected'); END",
    ],
    [
      'journal',
      "CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON organization_representation_journal BEGIN SELECT RAISE(ABORT, 'injected'); END",
    ],
  ])('rolls back all start writes if %s insertion fails', async (_label, trigger) => {
    const { sqlite, db } = setup()
    await setOrganizationRepresentationApp(db, input.appId, { enabled: true })
    sqlite.exec(trigger)
    await expect(startOrganizationRepresentation(db, input)).rejects.toThrow()
    expect(sessionRows(sqlite)).toEqual([])
    expect(journalRows(sqlite)).toEqual([])
    expect(auditRows(sqlite)).toEqual([])
  })

  it('is default-off, App-bound and requires both members in the selected organization', async () => {
    const { sqlite, db } = setup()
    expect(await startOrganizationRepresentation(db, input)).toBeNull()
    await setOrganizationRepresentationApp(db, 'app-b', { enabled: true })
    expect(await startOrganizationRepresentation(db, input)).toBeNull()
    await setOrganizationRepresentationApp(db, 'app-a', { enabled: true })
    expect(
      await startOrganizationRepresentation(db, { ...input, organizationId: 'org-b' }),
    ).toBeNull()
    expect(await startOrganizationRepresentation(db, { ...input, actorUserId: 'other' })).toBeNull()
    expect(
      await startOrganizationRepresentation(db, { ...input, subjectUserId: 'other' }),
    ).toBeNull()
    expect(
      await startOrganizationRepresentation(db, { ...input, subjectUserId: 'actor' }),
    ).toBeNull()
    expect(auditRows(sqlite)).toEqual([])
    expect(journalRows(sqlite)).toEqual([])
  })

  it.each([
    ['actor is a member', "UPDATE member SET role = 'member' WHERE id = 'actor-a'"],
    ['actor has a custom role', "UPDATE member SET role = 'custom' WHERE id = 'actor-a'"],
    ['subject is owner', "UPDATE member SET role = 'owner' WHERE id = 'subject-a'"],
    ['subject is admin', "UPDATE member SET role = 'admin' WHERE id = 'subject-a'"],
    ['subject has platform role', "INSERT INTO user_platform_roles VALUES ('subject', 'staff', 0)"],
    ['actor disabled', "UPDATE user SET disabled = 1 WHERE id = 'actor'"],
    ['subject disabled', "UPDATE user SET disabled = 1 WHERE id = 'subject'"],
    ['organization inactive', "UPDATE organization SET status = 'suspended' WHERE id = 'org-a'"],
    ['session expired', "UPDATE session SET expires_at = 0 WHERE id = 'session-a'"],
    [
      'session credential revoked',
      "UPDATE session SET credential_generation = -1 WHERE id = 'session-a'",
    ],
  ])('refuses start when %s', async (_label, change) => {
    const { sqlite, db } = setup()
    await setOrganizationRepresentationApp(db, input.appId, { enabled: true })
    sqlite.exec(change)
    expect(await startOrganizationRepresentation(db, input)).toBeNull()
    expect(sessionRows(sqlite)).toEqual([])
    expect(journalRows(sqlite)).toEqual([])
    expect(auditRows(sqlite)).toEqual([])
  })

  it('accepts an admin actor and snapshots the configured inactivity interval', async () => {
    const { sqlite, db } = setup()
    sqlite.exec("UPDATE member SET role = 'admin' WHERE id = 'actor-a'")
    await setOrganizationRepresentationApp(db, input.appId, { enabled: true, inactivityMs: 120000 })
    const representation = await startOrganizationRepresentation(db, input)
    expect(representation).toMatchObject({ inactivityMs: 120000, endedReason: null })
    if (!representation) throw new Error('representation not started')
    expect(representation.expiresAt - representation.createdAt).toBe(120000)
  })

  it.each([
    [
      'actor role loss',
      "UPDATE member SET role = 'member' WHERE id = 'actor-a'",
      "UPDATE member SET role = 'owner' WHERE id = 'actor-a'",
    ],
    [
      'actor membership removal',
      "DELETE FROM member WHERE id = 'actor-a'",
      "INSERT INTO member VALUES ('actor-a', 'org-a', 'actor', 'owner', 0)",
    ],
    [
      'subject membership removal',
      "DELETE FROM member WHERE id = 'subject-a'",
      "INSERT INTO member VALUES ('subject-a', 'org-a', 'subject', 'member', 0)",
    ],
    [
      'actor disable',
      "UPDATE user SET disabled = 1 WHERE id = 'actor'",
      "UPDATE user SET disabled = 0 WHERE id = 'actor'",
    ],
    [
      'subject disable',
      "UPDATE user SET disabled = 1 WHERE id = 'subject'",
      "UPDATE user SET disabled = 0 WHERE id = 'subject'",
    ],
    [
      'subject owner',
      "UPDATE member SET role = 'owner' WHERE id = 'subject-a'",
      "UPDATE member SET role = 'member' WHERE id = 'subject-a'",
    ],
    [
      'subject admin',
      "UPDATE member SET role = 'admin' WHERE id = 'subject-a'",
      "UPDATE member SET role = 'member' WHERE id = 'subject-a'",
    ],
    [
      'subject platform role',
      "INSERT INTO user_platform_roles VALUES ('subject', 'staff', 0)",
      "DELETE FROM user_platform_roles WHERE user_id = 'subject'",
    ],
    [
      'organization status',
      "UPDATE organization SET status = 'suspended' WHERE id = 'org-a'",
      "UPDATE organization SET status = 'active' WHERE id = 'org-a'",
    ],
    [
      'App disable',
      "UPDATE organization_representation_apps SET enabled = 0 WHERE id = 'app-a'",
      "UPDATE organization_representation_apps SET enabled = 1 WHERE id = 'app-a'",
    ],
    [
      'session credential revocation',
      "UPDATE session SET credential_generation = -1 WHERE id = 'session-a'",
      "UPDATE session SET credential_generation = 0 WHERE id = 'session-a'",
    ],
  ])(
    'durably revokes after %s and restoration without an intervening read',
    async (_label, change, restore) => {
      const { sqlite, db, key } = await active()
      sqlite.exec(change)
      sqlite.exec(restore)
      expect(await renewOrganizationRepresentation(db, key)).toBe(false)
      expect(sessionRows(sqlite)).toEqual([
        expect.objectContaining({ id: key.expectedId, ended_reason: 'revoked' }),
      ])
      expect(await stopOrganizationRepresentation(db, key)).toBe(true)
      expect(journalRows(sqlite)).toHaveLength(1)
    },
  )

  it('does not revoke for unrelated App, organization, membership or user changes', async () => {
    const { sqlite, db, key } = await active()
    await setOrganizationRepresentationApp(db, 'app-b', { enabled: true })
    await setOrganizationRepresentationApp(db, 'app-b', { enabled: false })
    sqlite.exec("UPDATE member SET role = 'member' WHERE id = 'actor-b'")
    sqlite.exec("UPDATE organization SET status = 'suspended' WHERE id = 'org-b'")
    sqlite.exec("UPDATE user SET disabled = 1 WHERE id = 'other'")
    expect(await renewOrganizationRepresentation(db, { ...key, appId: 'app-b' })).toBe(false)
    expect(await stopOrganizationRepresentation(db, { ...key, appId: 'app-b' })).toBe(false)
    expect(await expireOrganizationRepresentation(db, { ...key, appId: 'app-b' })).toBe(false)
    expect(await renewOrganizationRepresentation(db, key)).toBe(true)
  })

  it('stops only the expected ID and retains the journal after stop, removal and sign-out', async () => {
    const { sqlite, db, key, representation } = await active()
    expect(await stopOrganizationRepresentation(db, { ...key, expectedId: 'stale' })).toBe(false)
    expect(await stopOrganizationRepresentation(db, key)).toBe(true)
    expect(await stopOrganizationRepresentation(db, key)).toBe(false)
    sqlite.exec(
      "DELETE FROM member WHERE id = 'subject-a'; DELETE FROM session WHERE id = 'session-a'",
    )
    expect(sessionRows(sqlite)).toEqual([])
    expect(journalRows(sqlite)).toEqual([
      expect.objectContaining({ delegation_id: representation.id, subject_user_id: 'subject' }),
    ])
  })

  it('retains the journal when sign-out cascades the live representation', async () => {
    const { sqlite, db, key, representation } = await active()
    sqlite.exec("DELETE FROM session WHERE id = 'session-a'")
    expect(await renewOrganizationRepresentation(db, key)).toBe(false)
    expect(sessionRows(sqlite)).toEqual([])
    expect(journalRows(sqlite)).toEqual([
      expect.objectContaining({ delegation_id: representation.id, subject_user_id: 'subject' }),
    ])
  })

  it('extends the persisted deadline on admitted activity before expiry', async () => {
    const { sqlite, db, key, representation } = await active()
    const earlierDeadline = representation.createdAt + 5 * 60_000
    sqlite
      .prepare('UPDATE organization_representation_sessions SET expires_at = ? WHERE id = ?')
      .run(earlierDeadline, representation.id)

    expect(await renewOrganizationRepresentation(db, key)).toBe(true)
    const deadline = sqlite
      .prepare('SELECT expires_at FROM organization_representation_sessions WHERE id = ?')
      .pluck()
      .get(representation.id)
    expect(deadline).toBeGreaterThan(earlierDeadline)
  })

  it.each(['expire-first', 'renew-first'])(
    'does not revive a past deadline in %s ordering',
    async (order) => {
      const { sqlite, db, key } = await active()
      sqlite.exec(
        "UPDATE organization_representation_sessions SET expires_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) - 1 WHERE session_id = 'session-a'",
      )
      const expire = () => expireOrganizationRepresentation(db, key)
      const renew = () => renewOrganizationRepresentation(db, key)
      const result = await Promise.all(
        order === 'expire-first' ? [expire(), renew()] : [renew(), expire()],
      )
      expect(result).toEqual(order === 'expire-first' ? [true, false] : [false, true])
      expect(await renewOrganizationRepresentation(db, key)).toBe(false)
      expect(sessionRows(sqlite)).toEqual([expect.objectContaining({ ended_reason: 'expired' })])
    },
  )

  it('does not replace a prior revocation with expiry', async () => {
    const { sqlite, db, key } = await active()
    sqlite.exec(
      "UPDATE organization_representation_sessions SET ended_reason = 'revoked', expires_at = 1",
    )
    expect(await expireOrganizationRepresentation(db, key)).toBe(true)
    expect(sessionRows(sqlite)).toEqual([expect.objectContaining({ ended_reason: 'revoked' })])
  })

  it.each(['stop-first', 'renew-first'])(
    'never resurrects a stopped delegation in %s ordering',
    async (order) => {
      const { sqlite, db, key } = await active()
      const stop = () => stopOrganizationRepresentation(db, key)
      const renew = () => renewOrganizationRepresentation(db, key)
      const result = await Promise.all(
        order === 'stop-first' ? [stop(), renew()] : [renew(), stop()],
      )
      expect(result).toEqual(order === 'stop-first' ? [true, false] : [true, true])
      expect(await renewOrganizationRepresentation(db, key)).toBe(false)
      expect(sessionRows(sqlite)).toEqual([])
    },
  )

  it('refuses representation when V1 is attached without changing the existing V1 writer', async () => {
    const { sqlite, db } = setup()
    const v1 = {
      id: 'v1',
      sessionId: 'session-a',
      actorUserId: 'actor',
      subjectUserId: 'other',
      organizationId: 'org-b',
      mode: 'read' as const,
      createdAt: 1,
    }
    await setOrganizationRepresentationApp(db, input.appId, { enabled: true })
    await startImpersonationSession(db, v1, { actorUserId: 'actor' })
    expect(await findImpersonationSession(db, input.sessionId)).toEqual(v1)
    expect(await startOrganizationRepresentation(db, input)).toBeNull()
    expect(
      await stopImpersonationSession(
        db,
        { sessionId: input.sessionId, expectedId: v1.id },
        { actorUserId: 'actor' },
      ),
    ).toBe(true)
    const representation = await startOrganizationRepresentation(db, input)
    expect(representation).not.toBeNull()
    await startImpersonationSession(db, v1, { actorUserId: 'actor' })
    expect(await findImpersonationSession(db, input.sessionId)).toEqual(v1)
    expect(sessionRows(sqlite)).toEqual([
      expect.objectContaining({ app_id: input.appId, organization_id: input.organizationId }),
    ])
  })
})
