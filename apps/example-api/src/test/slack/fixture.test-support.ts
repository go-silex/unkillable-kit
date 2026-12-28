import { TEST_ORIGIN } from '../api-fixture'

export const SLACK_ORIGIN = 'https://app.example.test'
export const SLACK_SCOPES =
  'chat:write,chat:write.public,channels:read,groups:read,im:write,users:read,users:read.email'

export type Call = { method: string; body: string }

export function slackTestEnv() {
  return {
    CORS_ORIGINS: TEST_ORIGIN,
    SLACK_PUBLIC_ORIGIN: SLACK_ORIGIN,
    SLACK_CLIENT_ID: 'client',
    SLACK_CLIENT_SECRET: 'secret',
    SLACK_APP_ID: 'A0123456789',
    SLACK_DEPLOYMENT_ID: 'example-api',
    SLACK_KEY_ID: 'current',
    SLACK_KEY: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
  }
}

/** Replaces global fetch with per-method scripted Slack replies; returns the restore. */
export function scriptedFetch(queues: Map<string, unknown[]>, calls: Call[]) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const method = String(input).split('/api/')[1] ?? ''
    calls.push({ method, body: typeof init?.body === 'string' ? init.body : '' })
    const answer = queues.get(method)?.shift()
    return Response.json(answer ?? { ok: false, error: 'not_in_script' })
  }
  return () => {
    globalThis.fetch = original
  }
}

export function accessBody() {
  return {
    ok: true,
    app_id: 'A0123456789',
    token_type: 'bot',
    access_token: `bot-${crypto.randomUUID()}`,
    scope: SLACK_SCOPES,
    bot_user_id: 'UBOT',
    team: { id: 'T1', name: 'Workspace One' },
    enterprise: null,
    is_enterprise_install: false,
    authed_user: { id: 'UINSTALLER' },
  }
}
