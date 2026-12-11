import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { KitRepoDb } from './db-type'
import { startImpersonationSession, startImpersonationSessionForApp } from './impersonation'
import {
  confirmOrganizationRepresentation,
  recordOrganizationRepresentationRequest,
  setOrganizationRepresentationApp,
  startOrganizationRepresentation,
  stopOrganizationRepresentation,
} from './organization-representation'

const binding = {
  appId: 'app',
  sessionId: 'session',
  actorUserId: 'actor',
  subjectUserId: 'subject',
  organizationId: 'org',
}
const context = { requestId: 'request', method: 'GET', path: '/items?private=1', ip: '192.0.2.1' }
const v1 = {
  id: 'v1',
  sessionId: 'session',
  actorUserId: 'actor',
  subjectUserId: 'subject',
  organizationId: 'org',
  mode: 'read' as const,
  createdAt: 1,
}

async function setup() {
  const sqlite = new Database(':memory:')
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished)
  const db = drizzle(d1 as Parameters<typeof drizzle>[0])
  sqlite.exec(
    "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('actor','Actor','actor@example.test',1,0,0), ('subject','Subject','subject@example.test',1,0,0)",
  )
  sqlite.exec("INSERT INTO organization (id,name,slug,created_at) VALUES ('org','Org','org',0)")
  sqlite.exec(
    "INSERT INTO member (id,organization_id,user_id,role,created_at) VALUES ('am','org','actor','owner',0), ('sm','org','subject','member',0)",
  )
  sqlite.exec(
    "INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at,credential_generation) VALUES ('session','token','actor',4102444800000,0,0,0)",
  )
  await setOrganizationRepresentationApp(db, 'app', { enabled: true })
  return { sqlite, db }
}

async function confirmed(db: KitRepoDb) {
  const confirmationId = await confirmOrganizationRepresentation(db, binding)
  if (!confirmationId) throw new Error('confirmation refused')
  return { ...binding, confirmationId }
}

describe('organization representation confirmation and admission', () => {
  it('requires an exact, unexpired, single-use server receipt and replaces earlier pending receipts', async () => {
    const { db, sqlite } = await setup()
    const first = await confirmed(db)
    const expiry = sqlite
      .prepare(
        "SELECT expires_at - CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER) FROM organization_representation_confirmations",
      )
      .pluck()
      .get() as number
    expect(expiry).toBeGreaterThan(0)
    expect(expiry).toBeLessThanOrEqual(300000)
    const second = await confirmed(db)
    expect(first.confirmationId).not.toBe(second.confirmationId)
    expect(await startOrganizationRepresentation(db, first)).toBeNull()
    expect(
      await startOrganizationRepresentation(db, { ...second, subjectUserId: 'actor' }),
    ).toBeNull()
    const row = await startOrganizationRepresentation(db, second)
    expect(row).not.toBeNull()
    expect(sqlite.prepare('SELECT * FROM organization_representation_confirmations').all()).toEqual(
      [],
    )
    if (!row) throw new Error('start refused')
    await stopOrganizationRepresentation(db, {
      appId: 'app',
      sessionId: 'session',
      expectedId: row.id,
    })
    expect(await startOrganizationRepresentation(db, second)).toBeNull()
    const expired = await confirmed(db)
    sqlite.exec('UPDATE organization_representation_confirmations SET expires_at = 0')
    expect(await startOrganizationRepresentation(db, expired)).toBeNull()
  })

  it.each([
    ['App', { appId: 'other-app' }],
    ['session', { sessionId: 'other-session' }],
    ['subject', { subjectUserId: 'other-subject' }],
    ['Organization', { organizationId: 'other-org' }],
  ])('binds the receipt independently to the %s', async (_label, change) => {
    const { db, sqlite } = await setup()
    sqlite.exec(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('other-subject','Other','other@example.test',1,0,0)",
    )
    sqlite.exec(
      "INSERT INTO organization (id,name,slug,created_at) VALUES ('other-org','Other Org','other-org',0)",
    )
    sqlite.exec(
      "INSERT INTO member (id,organization_id,user_id,role,created_at) VALUES ('other-subject-member','org','other-subject','member',0), ('other-actor-member','other-org','actor','admin',0), ('other-org-subject','other-org','subject','member',0)",
    )
    sqlite.exec(
      "INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at,credential_generation) VALUES ('other-session','other-token','actor',4102444800000,0,0,0)",
    )
    await setOrganizationRepresentationApp(db, 'other-app', { enabled: true })
    const receipt = await confirmed(db)
    const alternative = { ...binding, ...change }
    expect(
      await startOrganizationRepresentation(db, {
        ...alternative,
        confirmationId: receipt.confirmationId,
      }),
    ).toBeNull()
    const alternativeId = await confirmOrganizationRepresentation(db, alternative)
    expect(alternativeId).not.toBeNull()
    if (!alternativeId) throw new Error('alternative confirmation refused')
    expect(
      await startOrganizationRepresentation(db, { ...alternative, confirmationId: alternativeId }),
    ).not.toBeNull()
  })

  it.each(['v1-first', 'representation-first'] as const)(
    'serializes mixed writers in %s ordering without orphaned audit or journal',
    async (order) => {
      const { db, sqlite } = await setup()
      const receipt = await confirmed(db)
      const startV1 = () => startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app')
      const startRepresentation = () => startOrganizationRepresentation(db, receipt)
      const results =
        order === 'v1-first'
          ? await Promise.all([startV1(), startRepresentation()])
          : await Promise.all([startRepresentation(), startV1()])
      expect(results.filter(Boolean)).toHaveLength(1)
      const v1Rows = sqlite.prepare('SELECT id FROM impersonation_sessions').all()
      const representationRows = sqlite
        .prepare('SELECT id FROM organization_representation_sessions')
        .all()
      expect(v1Rows.length + representationRows.length).toBe(1)
      const audit = sqlite
        .prepare(
          "SELECT action FROM audit_events WHERE action IN ('impersonation.started', 'organization_representation.started')",
        )
        .all()
      expect(audit).toEqual([
        { action: v1Rows.length ? 'impersonation.started' : 'organization_representation.started' },
      ])
      expect(
        sqlite.prepare('SELECT delegation_id FROM organization_representation_journal').all(),
      ).toHaveLength(representationRows.length)
    },
  )

  it('refuses a confirmed representation when V1 starts first', async () => {
    const { db, sqlite } = await setup()
    const receipt = await confirmed(db)
    expect(await startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app')).toBe(
      true,
    )
    expect(await startOrganizationRepresentation(db, receipt)).toBeNull()
    expect(sqlite.prepare('SELECT id FROM organization_representation_sessions').all()).toEqual([])
    expect(
      sqlite.prepare('SELECT delegation_id FROM organization_representation_journal').all(),
    ).toEqual([])
    expect(
      sqlite
        .prepare("SELECT action FROM audit_events WHERE action = 'impersonation.started'")
        .all(),
    ).toHaveLength(1)
  })

  it('refuses V1 when a confirmed representation starts first', async () => {
    const { db, sqlite } = await setup()
    const receipt = await confirmed(db)
    expect(await startOrganizationRepresentation(db, receipt)).not.toBeNull()
    expect(await startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app')).toBe(
      false,
    )
    expect(sqlite.prepare('SELECT id FROM impersonation_sessions').all()).toEqual([])
    expect(
      sqlite
        .prepare("SELECT action FROM audit_events WHERE action = 'impersonation.started'")
        .all(),
    ).toEqual([])
    expect(
      sqlite.prepare('SELECT delegation_id FROM organization_representation_journal').all(),
    ).toHaveLength(1)
  })

  it('allows at most one start from the same receipt', async () => {
    const { db, sqlite } = await setup()
    const receipt = await confirmed(db)
    const results = await Promise.all([
      startOrganizationRepresentation(db, receipt),
      startOrganizationRepresentation(db, receipt),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(
      sqlite
        .prepare("SELECT * FROM audit_events WHERE action = 'organization_representation.started'")
        .all(),
    ).toHaveLength(1)
  })

  it('rechecks eligibility at start and retains confirmation on failed atomic audit', async () => {
    const { db, sqlite } = await setup()
    const receipt = await confirmed(db)
    sqlite.exec("UPDATE member SET role = 'owner' WHERE id = 'sm'")
    expect(await startOrganizationRepresentation(db, receipt)).toBeNull()
    sqlite.exec(
      "UPDATE member SET role = 'member' WHERE id = 'sm'; CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'failure'); END",
    )
    await expect(startOrganizationRepresentation(db, receipt)).rejects.toThrow()
    expect(
      sqlite.prepare('SELECT id FROM organization_representation_confirmations').pluck().get(),
    ).toBe(receipt.confirmationId)
    expect(sqlite.prepare('SELECT id FROM organization_representation_sessions').all()).toEqual([])
    sqlite.exec('DROP TRIGGER fail_audit')
    expect(await startOrganizationRepresentation(db, receipt)).not.toBeNull()
  })

  it('records only a live exact attachment, fails closed on audit errors and strips query strings', async () => {
    const { db, sqlite } = await setup()
    const row = await startOrganizationRepresentation(db, await confirmed(db))
    if (!row) throw new Error('start refused')
    const attempt = { ...row, mode: 'read' as const }
    expect(await recordOrganizationRepresentationRequest(db, attempt, context)).toBe(true)
    const audit = sqlite
      .prepare("SELECT meta_json FROM audit_events WHERE action = 'impersonation.request.attempt'")
      .pluck()
      .get() as string
    expect(JSON.parse(audit)).toMatchObject({ path: '/items', appId: 'app', delegationId: row.id })
    expect(
      await recordOrganizationRepresentationRequest(db, { ...attempt, appId: 'other' }, context),
    ).toBe(false)
    expect(
      await recordOrganizationRepresentationRequest(
        db,
        { ...attempt, subjectUserId: 'actor' },
        context,
      ),
    ).toBe(false)
    sqlite.exec(
      "CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'failure'); END",
    )
    await expect(recordOrganizationRepresentationRequest(db, attempt, context)).rejects.toThrow()
    sqlite.exec(
      'DROP TRIGGER fail_audit; UPDATE organization_representation_sessions SET expires_at = 0',
    )
    expect(await recordOrganizationRepresentationRequest(db, attempt, context)).toBe(false)
  })

  it('blocks matching-App V1 on active or terminal representation but preserves other App behavior', async () => {
    const { db, sqlite } = await setup()
    const row = await startOrganizationRepresentation(db, await confirmed(db))
    if (!row) throw new Error('start refused')
    expect(await startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app')).toBe(
      false,
    )
    sqlite.exec("UPDATE organization_representation_sessions SET ended_reason = 'revoked'")
    expect(await startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app')).toBe(
      false,
    )
    expect(
      sqlite.prepare("SELECT * FROM audit_events WHERE action = 'impersonation.started'").all(),
    ).toEqual([])
    expect(await startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'other')).toBe(
      true,
    )
    await expect(
      startImpersonationSessionForApp(db, { ...v1, id: 'v2' }, { actorUserId: 'actor' }, 'app'),
    ).rejects.toThrow()
  })

  it('rolls back an App-aware V1 start if its attempt audit fails', async () => {
    const { db, sqlite } = await setup()
    sqlite.exec(
      "CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'failure'); END",
    )
    await expect(
      startImpersonationSessionForApp(db, v1, { actorUserId: 'actor' }, 'app'),
    ).rejects.toThrow()
    expect(sqlite.prepare('SELECT * FROM impersonation_sessions').all()).toEqual([])
  })

  it('refuses confirmation for disabled Apps, invalid personal sessions and attached V1', async () => {
    const { db, sqlite } = await setup()
    expect(
      await confirmOrganizationRepresentation(db, { ...binding, appId: 'disabled' }),
    ).toBeNull()
    expect(
      await confirmOrganizationRepresentation(db, { ...binding, actorUserId: 'subject' }),
    ).toBeNull()
    sqlite.exec("UPDATE session SET expires_at = 0 WHERE id = 'session'")
    expect(await confirmOrganizationRepresentation(db, binding)).toBeNull()
    sqlite.exec("UPDATE session SET expires_at = 4102444800000 WHERE id = 'session'")
    await startImpersonationSession(db, v1, { actorUserId: 'actor' })
    expect(await confirmOrganizationRepresentation(db, binding)).toBeNull()
  })
})
