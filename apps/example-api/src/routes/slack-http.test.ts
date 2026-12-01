import { upsertOrgModule, upsertPlatformModule } from '@kit/auth/repos/platform-modules'
import { createDb } from '@kit/db'
import { createDestination } from '@kit/notifications/repos'
import { kitNotificationDestinations } from '@kit/notifications/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createApp } from '../app'
import { schema } from '../db/schema'
import { seedTenancyDemo } from '../seed/seed-tenancy'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { loginCookie } from '../test/api-fixture'
import { hashFixtureCredential } from '../test/fixture-credential'
import { createMemoryEnv } from '../test/memory-env'

const ORIGIN = 'http://localhost:5173'
const SLACK_ORIGIN = 'https://app.example.test'
const SCOPES =
  'chat:write,chat:write.public,channels:read,groups:read,im:write,users:read,users:read.email'

type Call = { method: string; body: string }

async function started() {
  const app = createApp()
  const env = createMemoryEnv({
    CORS_ORIGINS: ORIGIN,
    SLACK_PUBLIC_ORIGIN: SLACK_ORIGIN,
    SLACK_CLIENT_ID: 'client',
    SLACK_CLIENT_SECRET: 'secret',
    SLACK_APP_ID: 'A0123456789',
    SLACK_DEPLOYMENT_ID: 'example-api',
    SLACK_KEY_ID: 'current',
    SLACK_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
  })
  const db = createDb(env.DB as unknown as D1Database, schema)
  await seedTenancyDemo(db, { environment: 'test', force: true }, hashFixtureCredential)
  return { app, env, db }
}

function scriptedFetch(queues: Map<string, unknown[]>, calls: Call[]) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(input).split('/api/')[1] ?? ''
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ method, body })
    const answer = queues.get(method)?.shift()
    if (answer === undefined) {
      return Response.json({ ok: false, error: 'not_in_script' })
    }
    return Response.json(answer)
  }
  return () => {
    globalThis.fetch = original
  }
}

function accessBody() {
  return {
    ok: true,
    app_id: 'A0123456789',
    token_type: 'bot',
    access_token: `bot-${crypto.randomUUID()}`,
    scope: SCOPES,
    bot_user_id: 'UBOT',
    team: { id: 'T1', name: 'Workspace One' },
    enterprise: null,
    is_enterprise_install: false,
    authed_user: { id: 'UINSTALLER' },
  }
}

function channelBody(id: string, flags: Record<string, unknown> = {}) {
  return {
    ok: true,
    channel: {
      id,
      name: 'room',
      is_private: false,
      is_archived: false,
      is_member: false,
      ...flags,
    },
  }
}

async function install(
  app: ReturnType<typeof createApp>,
  env: Awaited<ReturnType<typeof started>>['env'],
  cookie: string,
  queues: Map<string, unknown[]>,
) {
  queues.set('oauth.v2.access', [accessBody()])
  const headers = { cookie, origin: ORIGIN, 'content-type': 'application/json' }
  const begun = await app.request(
    '/api/orgs/org_acme/slack/installation/authorize',
    { method: 'POST', headers, body: '{}' },
    env,
  )
  expect(begun.status).toBe(200)
  const begunBody = (await begun.json()) as { authorizationUrl: string }
  const state = new URL(begunBody.authorizationUrl).searchParams.get('state')
  if (!state) throw new Error('Missing state')
  const callback = await app.request(
    `/api/orgs/org_acme/slack/installation/callback?state=${encodeURIComponent(state)}&code=install-code`,
    { headers: { cookie } },
    env,
  )
  expect(callback.status).toBe(303)
  expect(callback.headers.get('location')).toContain('result=ok')
  const read = await app.request(
    '/api/orgs/org_acme/slack/installation',
    { headers: { cookie } },
    env,
  )
  const readBody = (await read.json()) as {
    installation: { installationId: string; generation: number } | null
  }
  const installation = readBody.installation
  if (!installation?.installationId) throw new Error('Missing installation')
  return installation
}

describe('slack HTTP proofs', () => {
  it('pages the channel picker and refuses a stale cursor without Slack', async () => {
    const { app, env } = await started()
    const calls: Call[] = []
    const queues = new Map<string, unknown[]>()
    const restore = scriptedFetch(queues, calls)
    try {
      const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD, ORIGIN)
      await install(app, env, cookie, queues)
      queues.set('conversations.list', [
        { ok: true, channels: [], response_metadata: { next_cursor: 'page-2' } },
        { ok: true, channels: [], response_metadata: { next_cursor: '' } },
      ])
      const first = await app.request(
        '/api/orgs/org_acme/slack/channels?limit=1',
        { headers: { cookie } },
        env,
      )
      const page = (await first.json()) as { items: unknown[]; nextCursor: string | null }
      expect(page.items).toEqual([])
      expect(typeof page.nextCursor).toBe('string')
      const cursor = page.nextCursor
      if (!cursor) throw new Error('Missing cursor')
      expect(calls.filter((call) => call.method === 'conversations.list')).toHaveLength(1)
      expect(calls.at(-1)?.body).toContain('limit=1')
      expect(calls.at(-1)?.body).toContain('exclude_archived=true')
      const second = await app.request(
        `/api/orgs/org_acme/slack/channels?cursor=${encodeURIComponent(cursor)}&limit=1`,
        { headers: { cookie } },
        env,
      )
      expect(second.status).toBe(200)
      expect(await second.json()).toMatchObject({ items: [], nextCursor: null })
      expect(calls.filter((call) => call.method === 'conversations.list')).toHaveLength(2)
      expect(calls.at(-1)?.body).toContain('cursor=page-2')
      await install(app, env, cookie, queues)
      const before = calls.filter((call) => call.method === 'conversations.list').length
      const stale = await app.request(
        `/api/orgs/org_acme/slack/channels?cursor=${encodeURIComponent(cursor)}`,
        { headers: { cookie } },
        env,
      )
      expect(stale.status).toBe(404)
      expect(calls.filter((call) => call.method === 'conversations.list')).toHaveLength(before)
    } finally {
      restore()
      env.close()
    }
  })

  it('refuses forbidden channels without writing and accepts a public channel', async () => {
    const { app, env, db } = await started()
    const calls: Call[] = []
    const queues = new Map<string, unknown[]>()
    const restore = scriptedFetch(queues, calls)
    try {
      await upsertPlatformModule(db, {
        moduleId: 'flows',
        available: true,
        configJson: null,
        updatedAt: 1,
      })
      await upsertOrgModule(db, {
        organizationId: 'org_acme',
        moduleId: 'flows',
        enabled: true,
        updatedAt: 1,
      })
      const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD, ORIGIN)
      const installation = await install(app, env, cookie, queues)
      const headers = { cookie, origin: ORIGIN, 'content-type': 'application/json' }
      const post = (id: string) =>
        app.request(
          '/api/orgs/org_acme/notification-destinations',
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              channel: 'slack',
              externalId: JSON.stringify(['slack', installation.installationId, id]),
              selector: { kind: 'type', value: 'flows.approval_requested' },
            }),
          },
          env,
        )
      for (const [id, flags] of [
        ['C0ARCHIVED', { is_archived: true }],
        ['C0PRIVATE', { is_private: true, is_member: false }],
        ['C0IM', { is_im: true }],
        ['C0MPIM', { is_mpim: true }],
      ] as const) {
        queues.set('conversations.info', [channelBody(id, flags)])
        const before = calls.filter((call) => call.method === 'conversations.info').length
        const refused = await post(id)
        expect(refused.status).toBe(400)
        expect(calls.filter((call) => call.method === 'conversations.info')).toHaveLength(
          before + 1,
        )
      }
      expect(await db.select().from(kitNotificationDestinations)).toEqual([])
      queues.set('conversations.info', [channelBody('C0PUBLIC')])
      const created = await post('C0PUBLIC')
      expect(created.status).toBe(201)
      const rows = await db.select().from(kitNotificationDestinations)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.externalId).toContain('C0PUBLIC')
    } finally {
      restore()
      env.close()
    }
  })

  it('rechecks the stored channel before committing a destination update', async () => {
    const { app, env, db } = await started()
    const calls: Call[] = []
    const queues = new Map<string, unknown[]>()
    const restore = scriptedFetch(queues, calls)
    try {
      await upsertPlatformModule(db, {
        moduleId: 'flows',
        available: true,
        configJson: null,
        updatedAt: 1,
      })
      await upsertOrgModule(db, {
        organizationId: 'org_acme',
        moduleId: 'flows',
        enabled: true,
        updatedAt: 1,
      })
      const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD, ORIGIN)
      const installation = await install(app, env, cookie, queues)
      const headers = { cookie, origin: ORIGIN, 'content-type': 'application/json' }
      queues.set('conversations.info', [channelBody('C0PUBLIC')])
      const created = await app.request(
        '/api/orgs/org_acme/notification-destinations',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            channel: 'slack',
            externalId: JSON.stringify(['slack', installation.installationId, 'C0PUBLIC']),
            selector: { kind: 'type', value: 'flows.approval_requested' },
          }),
        },
        env,
      )
      expect(created.status).toBe(201)
      const { destination } = (await created.json()) as { destination: { id: string } }
      queues.set('conversations.info', [channelBody('C0PUBLIC', { is_archived: true })])
      const refused = await app.request(
        `/api/orgs/org_acme/notification-destinations/${destination.id}`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ selector: { kind: 'all' } }),
        },
        env,
      )
      expect(refused.status).toBe(400)
      expect((await db.select().from(kitNotificationDestinations))[0]?.selectorKind).toBe('type')
      const scripted = globalThis.fetch
      globalThis.fetch = async (input, init) => {
        const response = await scripted(input, init)
        if (String(input).includes('conversations.info')) {
          await env.DB.prepare(
            `UPDATE slack_installations
             SET status = 'disconnecting', status_reason = 'revocation_requested'
             WHERE org_id = ?`,
          )
            .bind('org_acme')
            .run()
        }
        return response
      }
      queues.set('conversations.info', [channelBody('C0PUBLIC')])
      const raced = await app.request(
        `/api/orgs/org_acme/notification-destinations/${destination.id}`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ selector: { kind: 'all' } }),
        },
        env,
      )
      expect(raced.status).toBe(404)
      expect((await db.select().from(kitNotificationDestinations))[0]?.selectorKind).toBe('type')
      globalThis.fetch = scripted
      await env.DB.prepare(
        "UPDATE slack_installations SET status = 'active', status_reason = NULL WHERE org_id = ?",
      )
        .bind('org_acme')
        .run()
      queues.set('conversations.info', [channelBody('C0PUBLIC')])
      const updated = await app.request(
        `/api/orgs/org_acme/notification-destinations/${destination.id}`,
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ selector: { kind: 'all' } }),
        },
        env,
      )
      expect(updated.status).toBe(200)
      expect(calls.filter((call) => call.method === 'conversations.info')).toHaveLength(4)
      expect((await db.select().from(kitNotificationDestinations))[0]?.selectorKind).toBe('all')
    } finally {
      restore()
      env.close()
    }
  })

  it('refuses another organization destination id without a provider call or a write', async () => {
    const { app, env, db } = await started()
    const calls: Call[] = []
    const restore = scriptedFetch(new Map(), calls)
    try {
      const cookie = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD, ORIGIN)
      await createDestination(db, {
        orgId: 'org_team',
        id: 'nd_foreign',
        channel: 'slack',
        externalId: JSON.stringify(['slack', 'other', 'C999999']),
        selector: { kind: 'all' },
        now: 1,
        audit: {
          id: 'aud_foreign',
          actorUserId: 'user_team_owner',
          orgId: 'org_team',
          targetId: 'nd_foreign',
          action: 'slack.destination_created',
          meta: {},
          createdAt: 1,
        },
      })
      const before = await db
        .select()
        .from(kitNotificationDestinations)
        .where(eq(kitNotificationDestinations.id, 'nd_foreign'))
      const headers = { cookie, origin: ORIGIN, 'content-type': 'application/json' }
      const put = await app.request(
        '/api/orgs/org_acme/notification-destinations/nd_foreign',
        {
          method: 'PUT',
          headers,
          body: JSON.stringify({ selector: { kind: 'type', value: 'tasks.assigned' } }),
        },
        env,
      )
      const deleted = await app.request(
        '/api/orgs/org_acme/notification-destinations/nd_foreign',
        { method: 'DELETE', headers },
        env,
      )
      const after = await db
        .select()
        .from(kitNotificationDestinations)
        .where(eq(kitNotificationDestinations.id, 'nd_foreign'))
      expect(put.status).toBe(404)
      expect(deleted.status).toBe(404)
      expect(after).toEqual(before)
      expect(calls).toEqual([])
    } finally {
      restore()
      env.close()
    }
  })
})
