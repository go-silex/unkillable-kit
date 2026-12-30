import { meResponseSchema } from '@kit/api-client/me'
import { describe, expect, it } from 'vitest'
import { TENANCY_PASSWORD } from '../../seed/tenancy-data'
import { loginCookie } from '../api-fixture'
import { createStaffFixture, PERMISSIONS } from './staff.test-support'

const ORG = 'org_acme'

describe('impersonation eligibility', () => {
  it('defaults both permissions off and only a super administrator can configure them', async () => {
    const { app, env, request, admin, actor, start } = await createStaffFixture()
    const targetCookie = await loginCookie(app, env, 'team-owner@kit.local', TENANCY_PASSWORD)
    const list = await request(admin, PERMISSIONS)
    expect(list.status).toBe(200)
    expect(((await list.json()) as { permissions: unknown[] }).permissions).toEqual(
      expect.arrayContaining([
        { role: 'staff', read: false, write: false },
        { role: 'super_admin', read: false, write: false },
      ]),
    )
    expect((await start('read')).status).toBe(403)
    for (const cookie of [actor, targetCookie]) {
      expect((await request(cookie, PERMISSIONS)).status).toBe(403)
      expect(
        (await request(cookie, PERMISSIONS, 'PATCH', { role: 'staff', read: true, write: true }))
          .status,
      ).toBe(403)
    }
  })

  it('enforces independent read and write grants', async () => {
    const { grant, start, stop } = await createStaffFixture()
    await grant(true, false)
    expect((await start('write')).status).toBe(403)
    const read = await start('read')
    expect(read.status).toBe(200)
    const { impersonation } = (await read.json()) as { impersonation: { id: string } }
    expect((await stop(impersonation.id)).status).toBe(200)
    await grant(false, true)
    expect((await start('read')).status).toBe(403)
    expect((await start('write')).status).toBe(200)
  })

  it('requires both memberships and rejects privileged, self, and chained subjects', async () => {
    const { grant, start, admin, actor, request } = await createStaffFixture()
    await grant(true, true)
    await grant(true, true, 'super_admin')
    expect((await start('read', admin)).status).toBe(403)
    expect((await start('read', actor, 'user_team_reader')).status).toBe(403)
    expect((await start('read', actor, 'user_staff')).status).toBeGreaterThanOrEqual(400)
    expect((await start('read', actor, 'user_super')).status).toBeGreaterThanOrEqual(400)
    const started = await start('read')
    expect(started.status).toBe(200)
    const { impersonation } = (await started.json()) as { impersonation: { id: string } }
    expect(
      (
        await request(
          actor,
          '/api/impersonation/start',
          'POST',
          {
            organizationId: ORG,
            subjectUserId: 'user_team_reader',
            mode: 'read',
          },
          impersonation.id,
        )
      ).status,
    ).toBeGreaterThanOrEqual(400)
    expect(
      (
        await request(
          actor,
          PERMISSIONS,
          'PATCH',
          { role: 'staff', read: true, write: true },
          impersonation.id,
        )
      ).status,
    ).toBe(403)
  })

  it('projects the target in only the pinned organization without affecting another actor session', async () => {
    const { app, env, grant, start, actor, request } = await createStaffFixture()
    const other = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    await grant(true, false)
    const before = meResponseSchema.parse(await (await request(actor, '/api/me')).json())
    expect(before.platformRole).toBe('staff')
    expect(before.impersonationPermissions).toEqual({ read: true, write: false })
    const started = await start('read')
    expect(started.status).toBe(200)
    const { impersonation } = (await started.json()) as { impersonation: { id: string } }
    const me = meResponseSchema.parse(await (await request(actor, '/api/me')).json())
    expect(me.subject).toBe('user_team_owner')
    expect(me.platformRole).toBeNull()
    expect(me.impersonationPermissions).toEqual({ read: true, write: false })
    expect(me.orgs.map((org) => org.id)).toEqual([ORG])
    expect(me.impersonation).toMatchObject({
      id: impersonation.id,
      active: true,
      mode: 'read',
      organizationId: ORG,
      actor: { id: 'user_staff' },
      subject: { id: 'user_team_owner' },
    })
    expect(JSON.stringify(me.impersonation)).not.toMatch(/sessionId|token/i)
    const otherMe = meResponseSchema.parse(await (await request(other, '/api/me')).json())
    expect(otherMe.subject).toBe('user_staff')
    expect(otherMe.impersonation).toBeNull()
    expect((await request(actor, '/api/tasks', 'GET', undefined, impersonation.id)).status).toBe(
      200,
    )
    expect(
      (
        await request(
          actor,
          '/api/tasks',
          'POST',
          { title: 'Forbidden', boardKey: 'main', visibility: 'shared' },
          impersonation.id,
        )
      ).status,
    ).toBe(403)
  })
})
