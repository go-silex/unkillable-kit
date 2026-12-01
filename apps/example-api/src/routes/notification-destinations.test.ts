import { createDb } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { createApp } from '../app'
import { schema } from '../db/schema'
import { seedTenancyDemo } from '../seed/seed-tenancy'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { loginCookie } from '../test/api-fixture'
import { hashFixtureCredential } from '../test/fixture-credential'
import { createMemoryEnv } from '../test/memory-env'

const ORIGIN = 'http://localhost:5173'

async function started() {
  const app = createApp()
  const env = createMemoryEnv({ CORS_ORIGINS: ORIGIN })
  const db = createDb(env.DB as unknown as D1Database, schema)
  await seedTenancyDemo(db, { environment: 'test', force: true }, hashFixtureCredential)
  return { app, env }
}

describe('notification destinations', () => {
  it('refuses a member, a foreign organization, and a channel name', async () => {
    const { app, env } = await started()
    const member = await loginCookie(app, env, 'team-owner@kit.local', TENANCY_PASSWORD, ORIGIN)
    const admin = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD, ORIGIN)
    const headers = { cookie: member, origin: ORIGIN }
    const memberResponse = await app.request(
      '/api/orgs/org_acme/notification-destinations',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ channel: 'slack', externalId: '[]', selector: { kind: 'all' } }),
      },
      env,
    )
    const foreign = await app.request(
      '/api/orgs/org_solo/notification-destinations',
      { headers: { cookie: admin } },
      env,
    )
    let called = false
    const original = globalThis.fetch
    globalThis.fetch = () => {
      called = true
      return Promise.reject(new Error('fetch must not run'))
    }
    const named = await app.request(
      '/api/orgs/org_acme/notification-destinations',
      {
        method: 'POST',
        headers: { cookie: admin, origin: ORIGIN },
        body: JSON.stringify({
          channel: 'slack',
          externalId: JSON.stringify(['slack', 'inst', 'https://evil.example/channel']),
          selector: { kind: 'all' },
        }),
      },
      env,
    )
    globalThis.fetch = original
    expect(memberResponse.status).toBe(403)
    expect(foreign.status).toBe(404)
    expect(named.status).toBe(400)
    expect(called).toBe(false)
  })

  it('refuses an anonymous caller, a reader, and tasks.assigned', async () => {
    const { app, env } = await started()
    const reader = await loginCookie(app, env, 'team-reader@kit.local', TENANCY_PASSWORD, ORIGIN)
    const admin = await loginCookie(app, env, 'team-owner@kit.local', TENANCY_PASSWORD, ORIGIN)
    const anonymous = await app.request('/api/orgs/org_team/notification-destinations', {}, env)
    const readerResponse = await app.request(
      '/api/orgs/org_team/notification-destinations',
      { method: 'POST', headers: { cookie: reader, origin: ORIGIN }, body: '{}' },
      env,
    )
    const offered = await app.request(
      '/api/orgs/org_team/notification-destinations',
      {
        method: 'POST',
        headers: { cookie: admin, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: 'slack',
          externalId: JSON.stringify(['slack', 'inst', 'C012345']),
          selector: { kind: 'type', value: 'tasks.assigned' },
        }),
      },
      env,
    )
    expect(anonymous.status).toBe(401)
    expect(readerResponse.status).toBe(403)
    expect(offered.status).toBe(400)
  })
})
