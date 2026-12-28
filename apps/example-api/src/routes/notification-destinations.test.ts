import { describe, expect, it } from 'vitest'
import { createSeededTenancyApi } from '../test/api-fixture'
import { businessSessionCookie } from '../test/business-session.test-support'
import { enableFlowsForOrgs } from '../test/flows-fixture.test-support'
import { slackTestEnv } from '../test/slack/fixture.test-support'

const ORIGIN = 'http://localhost:5173'

async function started() {
  return createSeededTenancyApi({ CORS_ORIGINS: ORIGIN })
}

describe('notification destinations', () => {
  it('refuses a member, a foreign organization, and a channel name', async () => {
    const { app, env, db } = await createSeededTenancyApi(slackTestEnv())
    await enableFlowsForOrgs(db, ['org_acme'])
    const now = Date.now()
    await env.DB.prepare(
      `INSERT INTO slack_installations (
        id, org_id, team_id, team_name, app_id, bot_user_id, granted_scopes_json,
        status, generation, token_ciphertext_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
    )
      .bind('inst', 'org_acme', 'TINST', 'Fixture', 'A0123456789', 'UBOT', '[]', '{}', now, now)
      .run()
    const member = await businessSessionCookie(env, 'team-owner@kit.local')
    const admin = await businessSessionCookie(env, 'staff@kit.local')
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
    let named: Response
    try {
      named = await app.request(
        '/api/orgs/org_acme/notification-destinations',
        {
          method: 'POST',
          headers: { cookie: admin, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({
            channel: 'slack',
            externalId: JSON.stringify(['slack', 'inst', 'https://evil.example/channel']),
            selector: { kind: 'all' },
          }),
        },
        env,
      )
    } finally {
      globalThis.fetch = original
    }
    expect(memberResponse.status).toBe(403)
    expect(foreign.status).toBe(404)
    expect(named.status).toBe(400)
    expect(await named.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid destination address' },
    })
    expect(called).toBe(false)
  })

  it('refuses an anonymous caller, a reader, and tasks.assigned', async () => {
    const { app, env } = await started()
    const reader = await businessSessionCookie(env, 'team-reader@kit.local')
    const admin = await businessSessionCookie(env, 'team-owner@kit.local')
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
