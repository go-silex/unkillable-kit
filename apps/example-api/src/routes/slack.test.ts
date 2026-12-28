import { describe, expect, it } from 'vitest'
import { createSeededTenancyApi } from '../test/api-fixture'
import { businessSessionCookie } from '../test/business-session.test-support'
import { slackTestEnv } from '../test/slack/fixture.test-support'

async function started() {
  return createSeededTenancyApi(slackTestEnv())
}

describe('slack routes', () => {
  it('refuses a member and a foreign organization', async () => {
    const { app, env } = await started()
    const member = await businessSessionCookie(env, 'team-owner@kit.local')
    const admin = await businessSessionCookie(env, 'staff@kit.local')
    const memberResponse = await app.request(
      '/api/orgs/org_acme/slack/installation',
      { headers: { cookie: member } },
      env,
    )
    const foreign = await app.request(
      '/api/orgs/org_solo/slack/installation',
      { headers: { cookie: admin } },
      env,
    )
    expect(memberResponse.status).toBe(403)
    expect(foreign.status).toBe(404)
  })

  it('refuses an anonymous caller and a reader', async () => {
    const { app, env } = await started()
    const reader = await businessSessionCookie(env, 'team-reader@kit.local')
    const anonymous = await app.request('/api/orgs/org_team/slack/installation', {}, env)
    const readerResponse = await app.request(
      '/api/orgs/org_team/slack/installation',
      { headers: { cookie: reader } },
      env,
    )
    expect(anonymous.status).toBe(401)
    expect(readerResponse.status).toBe(403)
  })

  it('returns no installation and keeps the callback on the configured origin', async () => {
    const { app, env } = await started()
    const admin = await businessSessionCookie(env, 'staff@kit.local')
    const read = await app.request(
      '/api/orgs/org_acme/slack/installation',
      { headers: { cookie: admin } },
      env,
    )
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ installation: null })
    const callback = await app.request(
      '/api/orgs/org_acme/slack/me/link/callback?state=missing&error=access_denied',
      { headers: { cookie: admin, host: 'evil.example' } },
      env,
    )
    expect(callback.status).toBe(303)
    expect(callback.headers.get('location')).toBe(
      'https://app.example.test/settings/slack?result=failed',
    )
    expect(callback.headers.get('cache-control')).toBe('no-store')
  })
})
