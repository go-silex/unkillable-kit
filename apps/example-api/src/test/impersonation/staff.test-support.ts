import { expect } from 'vitest'
import { TENANCY_PASSWORD } from '../../seed/tenancy-data'
import { createSeededDemoApi, fencedRequester, loginCookie } from '../api-fixture'

export const PERMISSIONS = '/api/admin/impersonation/permissions'

export async function createStaffFixture() {
  const ctx = await createSeededDemoApi({ seed: { environment: 'test', notes: false } })
  const admin = await loginCookie(ctx.app, ctx.env, 'super@kit.local', TENANCY_PASSWORD)
  const actor = await loginCookie(ctx.app, ctx.env, 'staff@kit.local', TENANCY_PASSWORD)
  const organizationId = 'org_acme'
  const request = fencedRequester(ctx, organizationId)
  async function grant(read: boolean, write: boolean, role = 'staff') {
    const response = await request(admin, PERMISSIONS, 'PATCH', { role, read, write })
    expect(response.status).toBe(200)
  }
  const start = (mode: 'read' | 'write', cookie = actor, subjectUserId = 'user_team_owner') =>
    request(cookie, '/api/impersonation/start', 'POST', { organizationId, subjectUserId, mode })
  const stop = (id: string) =>
    request(actor, '/api/impersonation/stop', 'POST', { impersonationId: id }, id)
  return { ...ctx, admin, actor, request, grant, start, stop }
}
