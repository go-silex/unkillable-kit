import { createHmac } from 'node:crypto'
import { AppError } from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { countD1RoundTrips, createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { describe, expect, it, onTestFinished } from 'vitest'
import { startImpersonationSessionForApp } from '../repos/impersonation'
import {
  confirmOrganizationRepresentation,
  setOrganizationRepresentationApp,
  startOrganizationRepresentation,
} from '../repos/organization-representation'
import { recordSessionCookie } from './effective-session-cookie'
import { createRequestAuthorization } from './request-authorization'

const binding = {
  appId: 'app-a',
  sessionId: 'session',
  actorUserId: 'actor',
  subjectUserId: 'subject',
  organizationId: 'org-a',
}
const INTERACTIVE = '/org/org-a/interactive'

async function setup() {
  const sqlite = new Database(':memory:')
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished)
  const db = createDb(d1, {})
  sqlite.exec(
    [
      "INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('actor', 'Actor', 'actor@example.test', 0, 0), ('subject', 'Subject', 'subject@example.test', 0, 0), ('other', 'Other', 'other@example.test', 0, 0)",
      "INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at, credential_generation) VALUES ('session', 'token', 'actor', 4102444800000, 0, 0, 0)",
      "INSERT INTO organization (id, name, slug, created_at) VALUES ('org-a', 'Org A', 'org-a', 0), ('org-b', 'Org B', 'org-b', 0)",
      "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('ma', 'org-a', 'actor', 'owner', 0), ('ms', 'org-a', 'subject', 'member', 0), ('mo', 'org-a', 'other', 'guest', 0), ('mb', 'org-b', 'actor', 'owner', 0)",
      "INSERT INTO organization_roles (id, organization_id, key, name, created_at) VALUES ('r-owner', 'org-a', 'owner', 'Owner', 0), ('r-member', 'org-a', 'member', 'Member', 0), ('r-guest', 'org-a', 'guest', 'Guest', 0)",
      "INSERT INTO platform_modules (module_id, available, updated_at) VALUES ('calendar', 1, 0), ('actor-only', 1, 0)",
      "INSERT INTO organization_modules (organization_id, module_id, enabled, updated_at) VALUES ('org-a', 'calendar', 1, 0), ('org-a', 'actor-only', 1, 0)",
      "INSERT INTO organization_role_module_grants (role_id, module_id, access) VALUES ('r-owner', 'calendar', 'write'), ('r-owner', 'actor-only', 'write'), ('r-guest', 'calendar', 'read'), ('r-member', 'calendar', 'read')",
    ].join(';'),
  )
  const issuer = { api: { getSession: async () => null } }
  const secret = crypto.randomUUID()
  recordSessionCookie(issuer, 'test.session', secret)
  const signature = createHmac('sha256', secret).update('token').digest('base64')
  const signedToken = encodeURIComponent(`token.${signature}`)
  const browser = { Cookie: `test.session=${signedToken}` }
  await setOrganizationRepresentationApp(db, binding.appId, { enabled: true })
  const confirmationId = await confirmOrganizationRepresentation(db, binding)
  if (!confirmationId) throw new Error('test confirmation not created')
  const attached = await startOrganizationRepresentation(db, { ...binding, confirmationId })
  if (!attached) throw new Error('test representation not started')
  const fenced = { ...browser, 'X-Impersonation-Id': attached.id }

  const leaseQuery = sqlite.prepare<[], { expires_at: number; ended_reason: string | null }>(
    'SELECT expires_at, ended_reason FROM organization_representation_sessions',
  )
  const expiryUpdate = sqlite.prepare(
    'UPDATE organization_representation_sessions SET expires_at = ?',
  )

  function compose(appId: string | undefined, database: KitD1Database = d1) {
    const app = new Hono()
    const auth = createRequestAuthorization({
      db: () => database,
      auth: () => issuer,
      modules: true,
      impersonation: {
        organizationRepresentation: appId ? { appId } : undefined,
        fence: (c) => c.req.header('X-Impersonation-Id'),
        audit: async () => {},
        operation({ method, path, routes }) {
          if (path === '/api/me') return { kind: 'recovery' }
          if (!routes.every((route) => route.method === method)) return null
          if (path.endsWith('/effectful')) return { kind: 'business', modules: [], op: 'read' }
          if (path.endsWith('/restricted'))
            return { kind: 'business', modules: ['actor-only'], op: 'read', organizationRead: true }
          return {
            kind: 'business',
            modules: ['calendar'],
            op: 'read',
            organizationRead: path.endsWith('/interactive') ? 'interactive' : true,
          }
        },
      },
    })
    app.onError((error) => {
      if (!(error instanceof AppError)) throw error
      return Response.json({ code: error.code }, { status: error.status })
    })
    app.get('/api/me', auth.requireAuth, (c) => {
      auth.markInteractiveOrganizationRead(c)
      return c.json(auth.view(c))
    })
    app.use('/org/*', auth.requireAuth)
    const read = auth.requireModule('calendar')
    const product: { admits: boolean; duringRead?: () => void } = { admits: true }
    app.get('/org/:orgId/interactive', read, (c) => {
      if (!product.admits) {
        // Even a premature mark cannot make a rejected response extend the lease.
        auth.markInteractiveOrganizationRead(c)
        throw AppError.forbidden('Product policy refused the read')
      }
      auth.markInteractiveOrganizationRead(c)
      if (c.req.header('If-None-Match') === '"current"') return c.body(null, 304)
      product.duringRead?.()
      return c.json(auth.view(c))
    })
    app.get('/org/:orgId/poll', read, (c) => {
      auth.markInteractiveOrganizationRead(c)
      if (c.req.header('If-None-Match') === '"current"') return c.body(null, 304)
      return c.json(auth.view(c))
    })
    app.get('/org/:orgId/restricted', auth.requireModule('actor-only'), (c) => c.text('entered'))
    app.get('/org/:orgId/effectful', auth.requireOrgContext(), (c) => c.text('entered'))
    app.post('/org/:orgId/interactive', read, (c) => c.text('entered'))
    return {
      product,
      request: (path: string, headers: HeadersInit = fenced, method = 'GET') =>
        app.request(path, { headers, method }),
    }
  }
  return { sqlite, db, d1, browser, fenced, attached, compose, leaseQuery, expiryUpdate }
}

describe('represented request admission and activity', () => {
  it('renews only after an admitted intentional read, with a server clock', async () => {
    const f = await setup()
    f.expiryUpdate.run(Date.now() + 60_000)
    const before = f.leaseQuery.get()!
    const app = f.compose(binding.appId)
    const claimed = { ...f.fenced, 'X-Interactive': 'true', 'X-Client-Time': '4102444800000' }
    expect((await app.request('/api/me', claimed)).status).toBe(200)
    expect(
      (await app.request('/org/org-a/poll', { ...claimed, 'Sec-Purpose': 'prefetch' })).status,
    ).toBe(200)
    expect((await app.request(INTERACTIVE, { ...claimed, 'Sec-Purpose': 'prefetch' })).status).toBe(
      200,
    )
    expect(
      (await app.request('/org/org-a/poll', { ...claimed, 'If-None-Match': '"current"' })).status,
    ).toBe(304)
    expect((await app.request(INTERACTIVE, f.browser)).status).toBe(409)
    expect((await app.request(INTERACTIVE, claimed, 'POST')).status).toBe(403)
    expect((await app.request('/org/org-a/effectful', claimed)).status).toBe(403)
    expect((await app.request('/org/org-b/interactive', claimed)).status).toBe(403)
    expect((await app.request('/org/org-a/restricted', claimed)).status).toBe(403)
    app.product.admits = false
    expect((await app.request(INTERACTIVE, claimed)).status).toBe(403)
    expect(f.leaseQuery.get()).toEqual(before)
    const measured = countD1RoundTrips(f.d1)
    const response = await f.compose(binding.appId, measured.db).request(INTERACTIVE, claimed)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      identity: { subject: 'subject' },
      organization: { role: 'member', bypass: false },
    })
    expect(measured.count).toBe(4) // Unscoped + scoped snapshot, attempt audit, activity.
    const renewed = f.leaseQuery.get()!
    expect(renewed.expires_at).toBeGreaterThan(before.expires_at + 3_000_000)
    expect(renewed.expires_at).toBeLessThan(Date.now() + 3_660_000)
    expect(renewed.ended_reason).toBeNull()
  })

  it('renews an admitted intentional conditional read even when the data has not changed', async () => {
    const f = await setup()
    f.expiryUpdate.run(Date.now() + 60_000)
    const before = f.leaseQuery.get()!.expires_at
    const response = await f.compose(binding.appId).request(INTERACTIVE, {
      ...f.fenced,
      'If-None-Match': '"current"',
    })
    expect(response.status).toBe(304)
    expect(f.leaseQuery.get()!.expires_at).toBeGreaterThan(before + 3_000_000)
  })

  it('background reads and recovery do not prevent durable expiry', async () => {
    const f = await setup()
    const app = f.compose(binding.appId)
    f.expiryUpdate.run(Date.now() + 60_000)
    const before = f.leaseQuery.get()!
    expect((await app.request('/org/org-a/poll')).status).toBe(200)
    expect((await app.request('/api/me')).status).toBe(200)
    expect(f.leaseQuery.get()).toEqual(before)
    f.expiryUpdate.run(1)
    expect((await app.request('/org/org-a/poll')).status).toBe(403)
    expect(await (await app.request('/api/me')).json()).toMatchObject({
      delegation: { recovery: true, representation: { active: false }, targetProfile: null },
    })
    expect(f.leaseQuery.get()).toEqual({ expires_at: 1, ended_reason: 'expired' })
  })

  it('cannot renew admitted work after a role loss that was already restored', async () => {
    const f = await setup()
    const app = f.compose(binding.appId)
    const oldExpiry = f.leaseQuery.get()!.expires_at
    app.product.duringRead = () =>
      f.sqlite.exec(
        [
          "UPDATE member SET role = 'member' WHERE id = 'ma'",
          "UPDATE member SET role = 'owner' WHERE id = 'ma'",
        ].join(';'),
      )
    expect((await app.request(INTERACTIVE)).status).toBe(200)
    expect(f.leaseQuery.get()).toEqual({ expires_at: oldExpiry, ended_reason: 'revoked' })
    expect((await app.request(INTERACTIVE)).status).toBe(403)
    expect(await (await app.request('/api/me')).json()).toMatchObject({
      delegation: { id: f.attached.id, recovery: true, representation: { active: false } },
    })
  })

  it('keeps App-local recovery ahead of V1 without changing V1 in a disabled App', async () => {
    const f = await setup()
    const bound = f.compose(binding.appId)
    const disabled = f.compose('app-b')
    expect((await disabled.request(INTERACTIVE)).status).toBe(409)
    expect(await (await disabled.request('/api/me', f.browser)).json()).toMatchObject({
      identity: { subject: 'actor' },
      organizationRepresentationEnabled: false,
    })
    f.sqlite.exec(
      "INSERT INTO user_platform_roles VALUES ('actor', 'super_admin', 0); INSERT INTO impersonation_role_permissions VALUES ('super_admin', 1, 1)",
    )
    expect(
      await startImpersonationSessionForApp(
        f.db,
        {
          id: 'legacy',
          sessionId: 'session',
          organizationId: 'org-a',
          actorUserId: 'actor',
          subjectUserId: 'other',
          mode: 'write',
          createdAt: 1,
        },
        { actorUserId: 'actor' },
        'app-b',
      ),
    ).toBe(true)
    const legacy = { ...f.browser, 'X-Impersonation-Id': 'legacy' }
    const v1Read = await disabled.request(INTERACTIVE, legacy)
    expect(v1Read.status).toBe(200)
    const view = await v1Read.json()
    expect(view).toMatchObject({
      identity: { subject: 'other' },
      delegation: { id: 'legacy', mode: 'write' },
    })
    expect(view.delegation).not.toHaveProperty('representation')
    expect((await bound.request(INTERACTIVE, legacy)).status).toBe(409)
    await setOrganizationRepresentationApp(f.db, binding.appId, { enabled: false })
    expect((await bound.request(INTERACTIVE)).status).toBe(403)
    expect(await (await bound.request('/api/me', legacy)).json()).toMatchObject({
      identity: { subject: 'subject' },
      delegation: { id: f.attached.id, representation: { active: false } },
    })
    expect((await disabled.request(INTERACTIVE, legacy)).status).toBe(200)
  })
})
