import { countD1RoundTrips } from '@kit/db/testing'
import { expect } from 'vitest'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { createSeededDemoApi, loginCookie, sessionHeaders, TEST_ORIGIN } from './api-fixture'

const orgId = 'org_acme'
const orgPath = `/api/orgs/${orgId}`

async function slackKey(): Promise<string> {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
}

export async function measureSlack(record: Set<string>) {
  const { app, env } = await createSeededDemoApi({
    env: {
      CORS_ORIGINS: TEST_ORIGIN,
      SLACK_PUBLIC_ORIGIN: 'https://app.example.test',
      SLACK_CLIENT_ID: 'client',
      SLACK_CLIENT_SECRET: 'secret',
      SLACK_APP_ID: 'A0123456789',
      SLACK_DEPLOYMENT_ID: 'example-api',
      SLACK_KEY_ID: 'current',
      SLACK_KEY: await slackKey(),
    },
    seed: { environment: 'test' },
  })
  const headers = sessionHeaders(
    await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD),
    orgId,
  )
  const probe = async (
    route: `${string} /${string}`,
    status: number,
    queries: number,
    options: { path?: string; body?: unknown } = {},
  ) => {
    const space = route.indexOf(' ')
    const measured = countD1RoundTrips(env.DB)
    const response = await app.request(
      options.path ?? route.slice(space + 1),
      {
        method: route.slice(0, space),
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      },
      { ...env, DB: measured.db },
    )
    expect(response.status, route).toBe(status)
    expect(measured.count, route).toBe(queries)
    record.add(route)
  }
  const missing = 'missing-state'
  await probe('GET /api/orgs/:orgId/slack/installation', 200, 2, {
    path: `${orgPath}/slack/installation`,
  })
  await probe('POST /api/orgs/:orgId/slack/installation/authorize', 200, 4, {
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
}
