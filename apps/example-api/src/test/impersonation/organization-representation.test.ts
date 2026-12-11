import { meResponseSchema } from '@kit/api-client/me'
import { setOrganizationRepresentationApp } from '@kit/auth/repos/organization-representation'
import { upsertOrgModule } from '@kit/auth/repos/platform-modules'
import { baMember, baOrganization, baUser, userPlatformRoles } from '@kit/auth/schema'
import { countD1RoundTrips } from '@kit/db/testing'
import { TASKS_MODULE_ID } from '@kit/tasks'
import { kitTaskStages } from '@kit/tasks/schema'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { TENANCY_PASSWORD } from '../../seed/tenancy-data'
import { mintApiKey } from '../../services/auth'
import { createSeededDemoApi, loginCookie, sessionHeaders } from '../api-fixture'

const selected = { organizationId: 'org_team', subjectUserId: 'user_team_reader', mode: 'read' }
const confirmPath = '/api/organization-representation/confirm'
const startPath = '/api/organization-representation/start'
const eligibilityPath = '/api/organization-representation/eligibility?organizationId=org_team'

async function setup(enabled = true) {
  const ctx = await createSeededDemoApi({ seed: { environment: 'test', notes: false } })
  const cookie = await loginCookie(ctx.app, ctx.env, 'team-owner@kit.local', TENANCY_PASSWORD)
  if (enabled) await setOrganizationRepresentationApp(ctx.db, 'example-api', { enabled: true })
  // The demo seeds Tasks only in Acme; this fixture exercises Team's reader grant.
  await upsertOrgModule(ctx.db, {
    organizationId: 'org_team',
    moduleId: TASKS_MODULE_ID,
    enabled: true,
    updatedAt: Date.now(),
  })
  const request = (path: string, method = 'GET', body?: object, fence = 'none') =>
    ctx.app.request(
      path,
      {
        method,
        headers: { ...sessionHeaders(cookie, 'org_team'), 'X-Impersonation-Id': fence },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      ctx.env,
    )
  const confirm = (body: object = selected) => request(confirmPath, 'POST', body)
  const start = (body: object) => request(startPath, 'POST', body)
  async function begin() {
    const response = await confirm()
    expect(response.status).toBe(200)
    const { confirmationId } = (await response.json()) as { confirmationId: string }
    const started = await start({ ...selected, confirmationId })
    expect(started.status).toBe(200)
    return ((await started.json()) as { id: string }).id
  }
  return { ...ctx, cookie, request, confirm, start, begin }
}

describe('Organization representation HTTP admission', () => {
  it('is disabled by default without changing V1 capability', async () => {
    const { env, request, confirm, start } = await setup(false)
    const me = meResponseSchema.parse(await (await request('/api/me')).json())
    expect(me.organizationRepresentation).toEqual({ enabled: false, session: null })
    expect(me.impersonation).toBeNull()
    expect((await confirm()).status).toBe(403)
    expect((await start({ ...selected, confirmationId: 'absent' })).status).toBe(403)
    const binding = env.DB
    const d1 = countD1RoundTrips(binding)
    env.DB = d1.db
    const eligibility = await request(eligibilityPath)
    env.DB = binding
    expect(eligibility.status).toBe(403)
    expect(d1.count).toBe(1)
  })

  it('lists only live eligible subjects and rejects malformed or cross-organization requests', async () => {
    const { app, env, cookie, request } = await setup()
    const binding = env.DB
    const d1 = countD1RoundTrips(binding)
    env.DB = d1.db
    const response = await request(eligibilityPath)
    env.DB = binding
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(await response.json()).toEqual({
      subjects: [{ id: 'user_team_reader', name: 'Team Reader' }],
      requestId: expect.any(String),
    })
    expect(d1.count).toBe(2)
    for (const path of [
      '/api/organization-representation/eligibility',
      '/api/organization-representation/eligibility?organizationId=',
      `${eligibilityPath}&organizationId=org_team`,
      `${eligibilityPath}&subjectUserId=user_team_reader`,
    ])
      expect((await request(path)).status, path).toBe(400)
    expect(
      (await request('/api/organization-representation/eligibility?organizationId=org_acme'))
        .status,
    ).toBe(403)
    const crossOrg = await app.request(
      '/api/organization-representation/eligibility?organizationId=org_acme',
      { headers: { ...sessionHeaders(cookie, 'org_acme'), 'X-Impersonation-Id': 'none' } },
      env,
    )
    expect(crossOrg.status).toBe(200)
    expect(await crossOrg.json()).toMatchObject({ subjects: [] })
  })

  it('rechecks eligibility at start and excludes inactive Organizations', async () => {
    const { db, request, confirm, start } = await setup()
    expect(await (await request(eligibilityPath)).json()).toMatchObject({
      subjects: [{ id: 'user_team_reader' }],
    })
    const confirmation = await confirm()
    const { confirmationId } = (await confirmation.json()) as { confirmationId: string }
    await db.update(baUser).set({ disabled: true }).where(eq(baUser.id, 'user_team_reader'))
    expect((await start({ ...selected, confirmationId })).status).toBe(403)
    await db.update(baUser).set({ disabled: false }).where(eq(baUser.id, 'user_team_reader'))
    await db
      .update(baOrganization)
      .set({ status: 'suspended' })
      .where(eq(baOrganization.id, 'org_team'))
    const response = await request(eligibilityPath)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ subjects: [] })
  })

  it('rejects API keys and represented sessions', async () => {
    const { app, env, db, cookie, request, begin } = await setup()
    const { key } = await mintApiKey(db, 'user_team_owner', {
      organizationId: 'org_team',
      scopes: ['read'],
    })
    const credentialHeaders: HeadersInit[] = [
      { authorization: `Bearer ${key}`, 'x-org-id': 'org_team' },
      { ...sessionHeaders(cookie, 'org_team'), authorization: `Bearer ${key}` },
    ]
    for (const headers of credentialHeaders) {
      const response = await app.request(eligibilityPath, { headers }, env)
      expect(response.status).toBe(403)
    }
    const id = await begin()
    const response = await request(eligibilityPath, 'GET', undefined, id)
    expect([403, 409]).toContain(response.status)
    await setOrganizationRepresentationApp(db, 'example-api', { enabled: false })
    const terminal = await request(eligibilityPath, 'GET', undefined, id)
    expect([403, 409]).toContain(terminal.status)
  })

  it('requires confirmation of the exact selected tuple and read mode', async () => {
    const { env, request, confirm, start } = await setup()
    expect(
      meResponseSchema.parse(await (await request('/api/me')).json()).organizationRepresentation,
    ).toEqual({ enabled: true, session: null })
    expect((await start({ ...selected, confirmationId: 'absent' })).status).toBe(403)
    expect((await confirm({ ...selected, mode: 'write' })).status).toBe(400)
    const binding = env.DB
    const confirmD1 = countD1RoundTrips(binding)
    env.DB = confirmD1.db
    const confirmed = await confirm()
    env.DB = binding
    expect(confirmed.status).toBe(200)
    expect(confirmD1.count).toBe(2)
    const { confirmationId } = (await confirmed.json()) as { confirmationId: string }
    expect((await start({ ...selected, organizationId: 'org_acme', confirmationId })).status).toBe(
      403,
    )
    expect((await start({ ...selected, mode: 'write', confirmationId })).status).toBe(400)
    const startD1 = countD1RoundTrips(binding)
    env.DB = startD1.db
    const started = await start({ ...selected, confirmationId })
    env.DB = binding
    expect(started.status).toBe(200)
    expect(startD1.count).toBe(2)
    const { id } = (await started.json()) as { id: string }
    const me = meResponseSchema.parse(await (await request('/api/me')).json())
    expect(me).toMatchObject({
      subject: 'user_team_reader',
      platformRole: null,
      impersonation: null,
      impersonationPermissions: { read: false, write: false },
      organizationRepresentation: {
        enabled: true,
        session: { id, mode: 'read', active: true, appId: 'example-api' },
      },
    })
    expect(me.orgs.map((org) => org.id)).toEqual(['org_team'])
    expect((await request(confirmPath, 'POST', selected, id)).status).toBe(409)
    expect((await request(startPath, 'POST', { ...selected, confirmationId }, id)).status).toBe(409)
  })

  it('rejects a conflicting Organization header without replacing or spending the confirmation', async () => {
    const { app, env, cookie, confirm, start } = await setup()
    const confirmed = await confirm()
    expect(confirmed.status).toBe(200)
    const { confirmationId } = (await confirmed.json()) as { confirmationId: string }
    const postWithMismatch = (path: string, body: object) =>
      app.request(
        path,
        {
          method: 'POST',
          headers: { ...sessionHeaders(cookie, 'org_acme'), 'X-Impersonation-Id': 'none' },
          body: JSON.stringify(body),
        },
        env,
      )
    expect((await postWithMismatch(confirmPath, selected)).status).toBe(403)
    expect((await postWithMismatch(startPath, { ...selected, confirmationId })).status).toBe(403)
    expect((await start({ ...selected, confirmationId })).status).toBe(200)
  })

  it.each(['self', 'outside', 'owner', 'admin', 'disabled', 'platform'] as const)(
    'refuses a disqualified %s subject without disclosing details',
    async (reason) => {
      const { db, request, confirm, start } = await setup()
      let subjectUserId = 'user_team_reader'
      if (reason === 'self') subjectUserId = 'user_team_owner'
      if (reason === 'outside') subjectUserId = 'user_solo'
      if (reason === 'owner' || reason === 'admin')
        await db
          .update(baMember)
          .set({ role: reason })
          .where(and(eq(baMember.organizationId, 'org_team'), eq(baMember.userId, subjectUserId)))
      if (reason === 'disabled')
        await db.update(baUser).set({ disabled: true }).where(eq(baUser.id, subjectUserId))
      if (reason === 'platform')
        await db
          .insert(userPlatformRoles)
          .values({ userId: subjectUserId, role: 'staff', updatedAt: Date.now() })
      const eligibility = await request(eligibilityPath)
      expect(eligibility.status).toBe(200)
      const { subjects } = (await eligibility.json()) as { subjects: { id: string }[] }
      expect(subjects.map((subject) => subject.id)).not.toContain(subjectUserId)
      const selection = { ...selected, subjectUserId }
      const confirmation = await confirm(selection)
      if (confirmation.status === 200) {
        const { confirmationId } = (await confirmation.json()) as { confirmationId: string }
        expect((await start({ ...selection, confirmationId })).status).toBe(403)
      } else expect(confirmation.status).toBe(403)
    },
  )

  it('admits an Organization admin but refuses an actor who is only a reader', async () => {
    const { app, env, db, request, confirm, start } = await setup()
    await db
      .update(baMember)
      .set({ role: 'reader' })
      .where(and(eq(baMember.organizationId, 'org_team'), eq(baMember.userId, 'user_team_owner')))
    const eligibility = await request(eligibilityPath)
    expect(eligibility.status).toBe(200)
    expect(await eligibility.json()).toMatchObject({ subjects: [] })
    const refused = await confirm()
    if (refused.status === 200) {
      const { confirmationId } = (await refused.json()) as { confirmationId: string }
      expect((await start({ ...selected, confirmationId })).status).toBe(403)
    } else expect(refused.status).toBe(403)

    const staff = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const selection = { organizationId: 'org_acme', subjectUserId: 'user_team_owner', mode: 'read' }
    const post = (path: string, body: object) =>
      app.request(
        path,
        {
          method: 'POST',
          headers: { ...sessionHeaders(staff, 'org_acme'), 'X-Impersonation-Id': 'none' },
          body: JSON.stringify(body),
        },
        env,
      )
    const confirmation = await post(confirmPath, selection)
    expect(confirmation.status).toBe(200)
    const { confirmationId } = (await confirmation.json()) as { confirmationId: string }
    expect((await post(startPath, { ...selection, confirmationId })).status).toBe(200)
  })

  it('denies writes and excluded channels, avoids lazy initialization, and fences stale return', async () => {
    const { app, env, db, cookie, request, begin } = await setup()
    const { key } = await mintApiKey(db, 'user_team_owner', {
      organizationId: 'org_team',
      scopes: ['read'],
    })
    const id = await begin()
    const mixed = await app.request(
      '/api/tasks',
      {
        headers: {
          ...sessionHeaders(cookie, 'org_team'),
          authorization: `Bearer ${key}`,
          'X-Impersonation-Id': id,
        },
      },
      env,
    )
    expect(mixed.status).toBe(403)
    const before = await db.select().from(kitTaskStages)
    expect(
      (await request('/api/tasks/stages?boardKey=uninitialized', 'GET', undefined, id)).status,
    ).toBe(200)
    expect(await db.select().from(kitTaskStages)).toEqual(before)
    for (const [path, method] of [
      ['/api/tasks', 'POST'],
      ['/api/keys', 'GET'],
      ['/api/mcp-identity/ticket', 'GET'],
      ['/api/auth/get-session', 'GET'],
    ])
      expect((await request(path, method, undefined, id)).status, path).toBe(403)
    expect(
      (await request('/api/impersonation/stop', 'POST', { impersonationId: 'stale' }, id)).status,
    ).toBe(409)
    expect(
      (await request('/api/impersonation/stop', 'POST', { impersonationId: id }, id)).status,
    ).toBe(200)
    expect(meResponseSchema.parse(await (await request('/api/me')).json()).subject).toBe(
      'user_team_owner',
    )
  })

  it('recovers terminal representation after disablement without exposing target profile', async () => {
    const { db, request, begin } = await setup()
    const id = await begin()
    await setOrganizationRepresentationApp(db, 'example-api', { enabled: false })
    const me = meResponseSchema.parse(await (await request('/api/me')).json())
    expect(me.orgs).toEqual([])
    expect(me.name).toBeUndefined()
    expect(me.email).toBeUndefined()
    expect(me.organizationRepresentation).toMatchObject({
      enabled: false,
      session: { id, active: false, subject: { id: 'user_team_reader' } },
    })
    expect(me.organizationRepresentation?.session?.subject.email).toBeUndefined()
    expect(
      (await request('/api/impersonation/stop', 'POST', { impersonationId: id }, id)).status,
    ).toBe(200)
  })

  it('can return when a concurrent probe has already persisted expiry', async () => {
    const { env, request, begin } = await setup()
    const id = await begin()
    const original = env.DB
    await original
      .prepare('UPDATE organization_representation_sessions SET expires_at = 1 WHERE id = ?')
      .bind(id)
      .run()
    let probed = false
    env.DB = {
      ...original,
      async batch(statements) {
        const batch = await original.batch(statements)
        if (!probed) {
          probed = true
          const probe = await request('/api/me', 'GET', undefined, id)
          const me = meResponseSchema.parse(await probe.json())
          expect(me.organizationRepresentation?.session).toMatchObject({ id, active: false })
        }
        return batch
      },
    }
    const returned = await request('/api/impersonation/stop', 'POST', { impersonationId: id }, id)
    expect(returned.status).toBe(200)
    expect(await returned.json()).toMatchObject({ stopped: true })
    const me = meResponseSchema.parse(await (await request('/api/me')).json())
    expect(me.organizationRepresentation?.session).toBeNull()
  })

  it('does not dispatch on audit failure and permits return independently', async () => {
    const { env, request, begin } = await setup()
    const id = await begin()
    await env.DB.prepare(
      "CREATE TRIGGER reject_representation_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
    ).run()
    const original = env.DB
    let taskReads = 0
    env.DB = {
      ...original,
      prepare(sql: string) {
        if (sql.includes('kit_tasks')) taskReads++
        return original.prepare(sql)
      },
    }
    expect((await request('/api/tasks', 'GET', undefined, id)).status).toBe(503)
    expect(taskReads).toBe(0)
    expect(
      (await request('/api/impersonation/stop', 'POST', { impersonationId: id }, id)).status,
    ).toBe(200)
  })
})
