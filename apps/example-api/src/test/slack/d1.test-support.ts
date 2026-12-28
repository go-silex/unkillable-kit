import { auditEvents } from '@kit/auth/schema'
import { slackInstallations } from '@kit/slack/schema'
import { and, eq } from 'drizzle-orm'
import { expect } from 'vitest'
import { createSeededDemoApi, sessionHeaders } from '../api-fixture'
import { businessSessionCookie } from '../business-session.test-support'
import { createProbe } from '../d1-route-fixture.test-support'
import { SLACK_SCOPES, slackTestEnv } from './fixture.test-support'

const orgId = 'org_acme'
const orgPath = `/api/orgs/${orgId}`

export async function measureSlack(record: Set<string>) {
  const { app, env, db } = await createSeededDemoApi({
    env: slackTestEnv(),
    seed: { environment: 'test' },
  })
  const headers = sessionHeaders(await businessSessionCookie(env, 'staff@kit.local'), orgId)
  const exactProbe = createProbe({ app, env }, headers, record)
  const probe = (
    route: `${string} /${string}`,
    status: number,
    queries: number,
    options: { path?: string; body?: unknown } = {},
  ) => exactProbe(route, queries, { ...options, status, exact: true })
  const missing = 'missing-state'
  await probe('GET /api/orgs/:orgId/slack/installation', 200, 2, {
    path: `${orgPath}/slack/installation`,
  })
  const authorized = await probe('POST /api/orgs/:orgId/slack/installation/authorize', 200, 4, {
    path: `${orgPath}/slack/installation/authorize`,
    body: {},
  })
  await probe('GET /api/orgs/:orgId/slack/installation/callback', 303, 1, {
    path: `${orgPath}/slack/installation/callback?state=${missing}&error=access_denied`,
  })
  await probe('DELETE /api/orgs/:orgId/slack/installation', 404, 2, {
    path: `${orgPath}/slack/installation`,
    body: { installationId: 'missing', generation: 1 },
  })
  await probe('GET /api/orgs/:orgId/slack/channels', 404, 2, {
    path: `${orgPath}/slack/channels`,
  })
  await probe('GET /api/orgs/:orgId/slack/me/link', 200, 2, {
    path: `${orgPath}/slack/me/link`,
  })
  await probe('POST /api/orgs/:orgId/slack/me/link/authorize', 404, 2, {
    path: `${orgPath}/slack/me/link/authorize`,
    body: {},
  })
  await probe('GET /api/orgs/:orgId/slack/me/link/callback', 303, 1, {
    path: `${orgPath}/slack/me/link/callback?state=${missing}&error=access_denied`,
  })
  await probe('DELETE /api/orgs/:orgId/slack/me/link', 404, 2, {
    path: `${orgPath}/slack/me/link`,
  })
  await probe('GET /api/orgs/:orgId/notification-destinations', 200, 3, {
    path: `${orgPath}/notification-destinations`,
  })
  await probe('POST /api/orgs/:orgId/notification-destinations', 400, 5, {
    path: `${orgPath}/notification-destinations`,
    body: {
      channel: 'slack',
      externalId: JSON.stringify(['slack', 'missing', 'C012345']),
      selector: { kind: 'type', value: 'flows.approval_requested' },
    },
  })
  await probe('PUT /api/orgs/:orgId/notification-destinations/:destinationId', 404, 2, {
    path: `${orgPath}/notification-destinations/nd_missing`,
    body: { selector: { kind: 'all' } },
  })
  await probe('DELETE /api/orgs/:orgId/notification-destinations/:destinationId', 404, 2, {
    path: `${orgPath}/notification-destinations/nd_missing`,
  })

  const { authorizationUrl } = (await authorized.json()) as { authorizationUrl: string }
  const state = new URL(authorizationUrl).searchParams.get('state')
  if (!state) throw new Error('Missing Slack OAuth state')
  const credential = crypto.randomUUID()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    if (String(input) !== 'https://slack.com/api/oauth.v2.access')
      throw new Error('Unexpected provider request')
    await env.DB.prepare('UPDATE member SET role = ? WHERE organization_id = ? AND user_id = ?')
      .bind('member', orgId, 'user_staff')
      .run()
    return Response.json({
      ok: true,
      app_id: 'A0123456789',
      token_type: 'bot',
      access_token: credential,
      scope: SLACK_SCOPES,
      bot_user_id: 'UBOT',
      team: { id: 'T1', name: 'Workspace One' },
      enterprise: null,
      is_enterprise_install: false,
    })
  }
  try {
    const refused = await probe('GET /api/orgs/:orgId/slack/installation/callback', 303, 5, {
      path: `${orgPath}/slack/installation/callback?state=${encodeURIComponent(state)}&code=install-code`,
    })
    expect(refused.headers.get('location')).toBe(
      `https://app.example.test/orgs/${orgId}/slack?result=failed`,
    )
    const audit = await db
      .select({
        action: auditEvents.action,
        targetId: auditEvents.targetId,
        meta: auditEvents.metaJson,
      })
      .from(auditEvents)
      .where(and(eq(auditEvents.orgId, orgId), eq(auditEvents.targetType, 'slack.installation')))
    expect(audit).toEqual([
      {
        action: 'slack.installation_refused',
        targetId: null,
        meta: '{"reason":"installer_authority_lost"}',
      },
    ])
    expect(await db.select({ id: slackInstallations.id }).from(slackInstallations)).toEqual([])
  } finally {
    globalThis.fetch = originalFetch
  }
}
