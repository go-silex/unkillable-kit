import {
  kitNotificationDeploymentRules,
  kitNotificationOrganizationRules,
} from '@kit/notifications/schema'
import { describe, expect, it } from 'vitest'
import { createNotificationFixture } from './fixture.test-support'

const body = {
  selector: { kind: 'type', value: 'tasks.assigned' },
  channel: 'email',
  enabled: false,
  locked: false,
}
const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

describe('admin notification request validation and cursors', () => {
  it('rejects unknown and repeated query parameters, malformed cursors and unsupported filters', async () => {
    const f = await createNotificationFixture()
    try {
      const headers = await f.headersFor('user_super')
      const lists = [
        '/api/platform/notification-rules',
        '/api/platform/notification-deliveries',
        '/api/orgs/org_solo/notification-rules',
        '/api/orgs/org_solo/notification-deliveries',
      ]
      const bad = [
        'q=secret',
        'limit=1&limit=2',
        'limit=0',
        'limit=101',
        'cursor=bad%25',
        `cursor=${'a'.repeat(513)}`,
        `cursor=${cursor({ createdAt: 1, id: 'valid', extra: 'secret-cursor-value' })}`,
        `cursor=${cursor({ createdAt: -1, id: 'x' })}`,
        `cursor=${cursor({ createdAt: 1, id: 'é' })}`,
        `cursor=${Buffer.from('{"createdAt":1,"id":"x","__proto__":{"polluted":true}}').toString('base64url')}`,
      ]
      for (const path of lists)
        for (const query of bad) {
          const response = await f.app.request(`${path}?${query}`, { headers }, f.env)
          expect(response.status, `${path}?${query}`).toBe(400)
          expect(await response.text()).not.toContain('secret-cursor-value')
        }
      for (const query of [
        'status=pending',
        'targetKind=user&targetKind=organization',
        'channel=email&channel=slack',
      ]) {
        expect(
          (
            await f.app.request(
              `/api/platform/notification-deliveries?${query}`,
              { headers },
              f.env,
            )
          ).status,
        ).toBe(400)
      }
      expect(
        (
          await f.app.request(
            '/api/orgs/org_solo/notification-deliveries?status=bogus',
            { headers },
            f.env,
          )
        ).status,
      ).toBe(400)
      expect(
        (
          await f.app.request(
            '/api/platform/notification-rules/missing?extra=1',
            { method: 'DELETE', headers },
            f.env,
          )
        ).status,
      ).toBe(400)
    } finally {
      f.env.close()
    }
  })

  it('rejects unknown body fields, raw prototype keys and unsupported selectors or channels', async () => {
    const f = await createNotificationFixture()
    try {
      const headers = await f.headersFor('user_super')
      const inputs = [
        JSON.stringify({ ...body, extra: true }),
        JSON.stringify({ ...body, selector: { ...body.selector, extra: true } }),
        '{"selector":{"kind":"type","value":"tasks.assigned"},"channel":"email","enabled":false,"locked":false,"__proto__":{"polluted":true}}',
        JSON.stringify({ ...body, selector: { kind: 'type', value: 'missing.type' } }),
        JSON.stringify({ ...body, channel: 'unknown' }),
        JSON.stringify({ ...body, channel: 'in_app' }),
        JSON.stringify({ ...body, enabled: true, locked: true }),
      ]
      for (const [path, requestHeaders] of [
        ['/api/platform/notification-rules', headers],
        ['/api/orgs/org_solo/notification-rules', await f.headersFor('user_solo')],
      ] as const) {
        for (const input of inputs) {
          const response = await f.app.request(
            path,
            { method: 'PUT', headers: requestHeaders, body: input },
            f.env,
          )
          expect(response.status, `${path} ${input}`).toBe(400)
        }
      }
    } finally {
      f.env.close()
    }
  })

  it('round-trips a maximum-size deployment rule cursor over HTTP', async () => {
    const f = await createNotificationFixture()
    try {
      const maxId = 'z'.repeat(256)
      const common = {
        selectorKind: 'type',
        channel: 'email',
        enabled: false,
        locked: false,
        createdAt: Number.MAX_SAFE_INTEGER,
        updatedAt: 1,
      }
      await f.db.insert(kitNotificationDeploymentRules).values([
        { ...common, id: maxId, selectorValue: 'tasks.assigned' },
        { ...common, id: 'a', selectorValue: 'flows.approval_requested' },
      ])
      const headers = await f.headersFor('user_super')
      const path = '/api/platform/notification-rules?limit=1'
      const response = await f.app.request(path, { headers }, f.env)
      expect(response.status).toBe(200)
      const first = (await response.json()) as { items: Array<{ id: string }>; nextCursor: string }
      expect(first.items.map((item) => item.id)).toEqual([maxId])
      expect(first.nextCursor.length).toBeLessThanOrEqual(512)
      const next = await f.app.request(`${path}&cursor=${first.nextCursor}`, { headers }, f.env)
      expect(next.status).toBe(200)
      const second = (await next.json()) as {
        items: Array<{ id: string }>
        nextCursor: string | null
      }
      expect(second.items.map((item) => item.id)).toEqual(['a'])
      expect(second.nextCursor).toBeNull()
    } finally {
      f.env.close()
    }
  })

  it('round-trips maximum-size rule cursors without crossing organization scope', async () => {
    const f = await createNotificationFixture()
    try {
      const maxId = 'z'.repeat(256)
      const common = {
        selectorKind: 'type',
        channel: 'email',
        enabled: false,
        locked: false,
        createdAt: Number.MAX_SAFE_INTEGER,
        updatedAt: 1,
      }
      await f.db.insert(kitNotificationOrganizationRules).values([
        { ...common, id: maxId, orgId: 'org_acme', selectorValue: 'tasks.assigned' },
        { ...common, id: 'a', orgId: 'org_acme', selectorValue: 'flows.approval_requested' },
        { ...common, id: 'foreign', orgId: 'org_solo', selectorValue: 'tasks.assigned' },
      ])
      const headers = await f.headersFor('user_staff')
      const path = '/api/orgs/org_acme/notification-rules?limit=1'
      const response = await f.app.request(path, { headers }, f.env)
      expect(response.status).toBe(200)
      const first = (await response.json()) as { items: Array<{ id: string }>; nextCursor: string }
      expect(first.items.map((x) => x.id)).toEqual([maxId])
      expect(first.nextCursor.length).toBeLessThanOrEqual(512)
      const next = await f.app.request(`${path}&cursor=${first.nextCursor}`, { headers }, f.env)
      expect(next.status).toBe(200)
      const second = (await next.json()) as {
        items: Array<{ id: string }>
        nextCursor: string | null
      }
      expect(second.items.map((x) => x.id)).toEqual(['a'])
      expect(second.nextCursor).toBeNull()
    } finally {
      f.env.close()
    }
  })
})

const rule = {
  selector: { kind: 'type', value: 'tasks.assigned' },
  channel: 'email',
  enabled: false,
  locked: false,
}
const routes = [
  ['GET', '/api/platform/notification-rules'],
  ['PUT', '/api/platform/notification-rules'],
  ['DELETE', '/api/platform/notification-rules/missing'],
  ['GET', '/api/platform/notification-deliveries'],
  ['GET', '/api/orgs/org_acme/notification-rules'],
  ['PUT', '/api/orgs/org_acme/notification-rules'],
  ['DELETE', '/api/orgs/org_acme/notification-rules/missing'],
  ['GET', '/api/orgs/org_acme/notification-deliveries'],
] as const

describe('notification administration authorization', () => {
  it('requires a session, including for an authenticated API key, on every endpoint', async () => {
    const f = await createNotificationFixture()
    try {
      const bearer = await f.bearerFor('user_staff', 'org_acme')
      for (const [method, path] of routes) {
        const body = method === 'PUT' ? JSON.stringify(rule) : undefined
        const anonymous = await f.app.request(
          path,
          { method, body, headers: { 'content-type': 'application/json' } },
          f.env,
        )
        expect(anonymous.status, `${method} ${path} anonymous`).toBe(401)
        const key = await f.app.request(path, { method, body, headers: bearer }, f.env)
        expect(key.status, `${method} ${path} API key`).toBe(403)
      }
    } finally {
      f.env.close()
    }
  })

  it('enforces platform roles, organization roles, foreign membership and header consistency', async () => {
    const f = await createNotificationFixture()
    try {
      const staff = await f.headersFor('user_staff')
      const superAdmin = await f.headersFor('user_super')
      const member = await f.headersFor('user_team_owner')
      const reader = await f.headersFor('user_team_reader')
      const call = (path: string, headers: Record<string, string>, method = 'GET') =>
        f.app.request(
          path,
          { method, headers, ...(method === 'PUT' ? { body: JSON.stringify(rule) } : {}) },
          f.env,
        )
      expect((await call('/api/platform/notification-rules', staff)).status).toBe(200)
      expect((await call('/api/platform/notification-rules', staff, 'PUT')).status).toBe(403)
      expect((await call('/api/platform/notification-rules/missing', staff, 'DELETE')).status).toBe(
        403,
      )
      expect((await call('/api/platform/notification-deliveries', staff)).status).toBe(403)
      expect((await call('/api/platform/notification-deliveries', superAdmin)).status).toBe(200)
      for (const suffix of ['notification-rules', 'notification-deliveries']) {
        expect((await call(`/api/orgs/org_acme/${suffix}`, staff)).status).toBe(200)
        expect((await call(`/api/orgs/org_acme/${suffix}`, member)).status).toBe(403)
        expect((await call(`/api/orgs/org_team/${suffix}`, reader)).status).toBe(403)
        expect((await call(`/api/orgs/org_solo/${suffix}`, staff)).status).toBe(404)
        expect(
          (await call(`/api/orgs/org_acme/${suffix}`, await f.headersFor('user_staff', 'org_beta')))
            .status,
        ).toBe(403)
      }
      expect((await call('/api/orgs/org_acme/notification-rules', member, 'PUT')).status).toBe(403)
      expect(
        (await call('/api/orgs/org_acme/notification-rules/missing', member, 'DELETE')).status,
      ).toBe(403)
      expect((await call('/api/orgs/org_team/notification-rules', reader, 'PUT')).status).toBe(403)
      expect(
        (await call('/api/orgs/org_team/notification-rules/missing', reader, 'DELETE')).status,
      ).toBe(403)
      expect((await call('/api/orgs/org_solo/notification-rules', superAdmin)).status).toBe(200)
      expect((await call('/api/orgs/org_solo/notification-deliveries', superAdmin)).status).toBe(
        200,
      )
      expect((await call('/api/orgs/org_solo/notification-rules', superAdmin, 'PUT')).status).toBe(
        404,
      )
      expect(
        (await call('/api/orgs/org_solo/notification-rules/missing', superAdmin, 'DELETE')).status,
      ).toBe(404)
      expect((await call('/api/orgs/org_solo/notifications', superAdmin)).status).toBe(404)
    } finally {
      f.env.close()
    }
  })
})
