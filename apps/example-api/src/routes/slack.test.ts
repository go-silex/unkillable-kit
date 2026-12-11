import { describe, expect, it } from 'vitest'
import type { createApp } from '../app'
import { createSeededTenancyApi } from '../test/api-fixture'
import { businessSessionCookie } from '../test/business-session.test-support'

const ORIGIN = 'http://localhost:5173'
const SLACK_ORIGIN = 'https://app.example.test'

async function key(): Promise<string> {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
}

async function started() {
  return createSeededTenancyApi({
    CORS_ORIGINS: ORIGIN,
    SLACK_PUBLIC_ORIGIN: SLACK_ORIGIN,
    SLACK_CLIENT_ID: 'client',
    SLACK_CLIENT_SECRET: 'secret',
    SLACK_APP_ID: 'A0123456789',
    SLACK_DEPLOYMENT_ID: 'example-api',
    SLACK_KEY_ID: 'current',
    SLACK_KEY: await key(),
  })
}

async function cookie(
  _app: ReturnType<typeof createApp>,
  env: Awaited<ReturnType<typeof started>>['env'],
  email: string,
) {
  return businessSessionCookie(env, email)
}

describe('slack routes', () => {
  it('refuses a member and a foreign organization', async () => {
    const { app, env } = await started()
    const member = await cookie(app, env, 'team-owner@kit.local')
    const admin = await cookie(app, env, 'staff@kit.local')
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
    const reader = await cookie(app, env, 'team-reader@kit.local')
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
    const admin = await cookie(app, env, 'staff@kit.local')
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
