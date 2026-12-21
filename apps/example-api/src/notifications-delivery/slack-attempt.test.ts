import { baUser } from '@kit/auth/schema'
import { loadDelivery } from '@kit/notifications/repos'
import { slackUserLinks } from '@kit/slack/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'
import type { createApp } from '../app'
import type { Env } from '../env'
import { notificationMessages } from '../messages'
import { createAppNotificationService } from '../services/notifications/app'
import { createSeededTenancyApi } from '../test/api-fixture'
import { businessSessionCookie } from '../test/business-session.test-support'
import { createRecordingNotificationRuntime } from '../test/notification-runtime'
import { sendSlackAttempt } from './slack-attempt'

const ORIGIN = 'http://localhost:5173'
const SLACK_ORIGIN = 'https://app.example.test'
const USER_ID = 'user_staff'
const ORG_ID = 'org_acme'
const SCOPES =
  'chat:write,chat:write.public,channels:read,groups:read,im:write,users:read,users:read.email'
const begunBody = z.object({ authorizationUrl: z.string() })
const installationBody = z.object({
  installation: z.object({ installationId: z.string(), generation: z.number() }).nullable(),
})

type Call = { method: string; body: string | null }
const postedMessage = z.object({
  channel: z.string(),
  text: z.string(),
  blocks: z.array(z.object({ text: z.object({ text: z.string() }).optional() })),
})
type App = ReturnType<typeof createApp>
type Started = Awaited<ReturnType<typeof started>>

async function started() {
  return createSeededTenancyApi({
    CORS_ORIGINS: ORIGIN,
    SLACK_PUBLIC_ORIGIN: SLACK_ORIGIN,
    SLACK_CLIENT_ID: 'client',
    SLACK_CLIENT_SECRET: 'secret',
    SLACK_APP_ID: 'A0123456789',
    SLACK_DEPLOYMENT_ID: 'example-api',
    SLACK_KEY_ID: 'current',
    SLACK_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
  })
}

/** Memory D1 omits unused session APIs; this path only prepares statements. */
function appEnv(env: Started['env']): Env {
  return env as unknown as Env
}

function scriptedFetch(queues: Map<string, unknown[]>, calls: Call[]) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(input).split('/api/')[1] ?? ''
    calls.push({ method, body: typeof init?.body === 'string' ? init.body : null })
    const answer = queues.get(method)?.shift()
    return Response.json(answer ?? { ok: false, error: 'not_in_script' })
  }
  return () => {
    globalThis.fetch = original
  }
}

async function install(
  app: App,
  env: Started['env'],
  cookie: string,
  queues: Map<string, unknown[]>,
) {
  queues.set('oauth.v2.access', [
    {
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
    },
  ])
  const begun = await app.request(
    `/api/orgs/${ORG_ID}/slack/installation/authorize`,
    {
      method: 'POST',
      headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' },
      body: '{}',
    },
    env,
  )
  expect(begun.status).toBe(200)
  const state = new URL(begunBody.parse(await begun.json()).authorizationUrl).searchParams.get(
    'state',
  )
  if (!state) throw new Error('Missing state')
  const callback = await app.request(
    `/api/orgs/${ORG_ID}/slack/installation/callback?state=${encodeURIComponent(state)}&code=install-code`,
    { headers: { cookie } },
    env,
  )
  expect(callback.status).toBe(303)
  const read = await app.request(
    `/api/orgs/${ORG_ID}/slack/installation`,
    { headers: { cookie } },
    env,
  )
  const installation = installationBody.parse(await read.json()).installation
  if (!installation) throw new Error('Missing installation')
  return installation
}

async function userDeliveries(db: Started['db']) {
  const created = await createAppNotificationService(
    db,
    createRecordingNotificationRuntime().runtime,
  ).notify({
    orgId: ORG_ID,
    type: 'tasks.assigned',
    source: { kind: 'task', id: 'oidc-boundary' },
    params: { taskTitle: 'Task' },
    userIds: [USER_ID],
  })
  const slack = []
  const email = []
  for (const ref of created.createdDeliveries) {
    const row = await loadDelivery(db, ref)
    if (!row || ref.kind !== 'user') continue
    if (row.channel === 'slack') slack.push({ ref, row })
    if (row.channel === 'email') email.push({ ref, status: row.status })
  }
  const slackDelivery = slack[0]
  const emailDelivery = email[0]
  if (!(slackDelivery && emailDelivery)) throw new Error('Missing user delivery')
  return { slack: slackDelivery, email: emailDelivery }
}

describe('App Slack identity boundary', () => {
  it('sends through an OIDC link when the admitted user email is unverified', async () => {
    const { app, env, db } = await started()
    const calls: Call[] = []
    const queues = new Map<string, unknown[]>()
    const restore = scriptedFetch(queues, calls)
    try {
      const cookie = await businessSessionCookie(env, 'staff@kit.local')
      const installation = await install(app, env, cookie, queues)
      await db
        .update(baUser)
        .set({ emailVerified: false, email: 'unverified@example.test' })
        .where(eq(baUser.id, USER_ID))
      await db.insert(slackUserLinks).values({
        installationId: installation.installationId,
        orgId: ORG_ID,
        userId: USER_ID,
        teamId: 'T1',
        issuer: 'https://slack.com',
        subject: 'UOIDC',
        slackUserId: 'UOIDC',
        createdAt: 1,
        updatedAt: 1,
      })
      calls.length = 0
      queues.set('conversations.open', [{ ok: true, channel: { id: 'D987' } }])
      queues.set('chat.postMessage', [{ ok: true, channel: 'D987', ts: '1712345678.012345' }])
      const { slack } = await userDeliveries(db)
      expect(await sendSlackAttempt(db, appEnv(env), slack.ref, slack.row)).toEqual({
        status: 'sent',
        code: null,
      })
      expect(calls.map((call) => call.method)).toEqual(['conversations.open', 'chat.postMessage'])
      const posted = postedMessage.parse(JSON.parse(calls[1]?.body ?? 'null'))
      const href = `${SLACK_ORIGIN}/app/tasks`
      expect(posted.channel).toBe('D987')
      const linkBlocks = posted.blocks.flatMap((block) => {
        const token = block.text?.text ?? ''
        const link = /^<([^|>]+)\|[^>]*>$/.exec(token)?.[1]
        return link ? [{ token, link }] : []
      })
      expect(linkBlocks.map((block) => block.link)).toEqual([href])
      // The rendered message without the appended link token, as the recipient reads it.
      const body = posted.text
        .replace(linkBlocks[0]?.token ?? '', '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&')
      expect(body).toContain(
        notificationMessages.t(notificationMessages.defaultLocale).taskAssigned,
      )
      expect([...new Set(body.match(/https?:\/\/[^\s<>|]+/g))]).toEqual([href])
    } finally {
      restore()
      env.close()
    }
  })

  it('makes no Slack call and no email fallback without a link', async () => {
    const { app, env, db } = await started()
    const calls: Call[] = []
    const queues = new Map<string, unknown[]>()
    const restore = scriptedFetch(queues, calls)
    try {
      const cookie = await businessSessionCookie(env, 'staff@kit.local')
      await install(app, env, cookie, queues)
      await db.update(baUser).set({ emailVerified: false }).where(eq(baUser.id, USER_ID))
      calls.length = 0
      const { slack, email } = await userDeliveries(db)
      expect(await sendSlackAttempt(db, appEnv(env), slack.ref, slack.row)).toEqual({
        status: 'skipped',
        code: 'identity_unavailable',
      })
      expect(calls).toEqual([])
      expect((await loadDelivery(db, email.ref))?.status).toBe(email.status)
    } finally {
      restore()
      env.close()
    }
  })
})
