import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose'
import { onTestFinished } from 'vitest'
import { OIDC_JWKS_URL } from '../config'
import { createSlack } from '../slack'
import type {
  Slack,
  SlackAuditEvent,
  SlackKeyring,
  SlackOptions,
  SlackSessionActor,
} from '../types'

export const CLIENT_ID = '1111.2222'
export const APP_ID = 'A0TESTAPP'
export const INSTALL_REDIRECT = 'https://app.example.test/slack/installation/callback'
export const LINK_REDIRECT = 'https://app.example.test/slack/link/callback'
export const DEPLOYMENT = 'test-deployment'
export const T0 = Date.UTC(2026, 0, 1)
/** Generated per run: distinctive values that a leak scan can find anywhere. */
export const GENERATED = {
  botCredential: `bot-${crypto.randomUUID()}`,
  clientCredential: `client-${crypto.randomUUID()}`,
}
const ALL_SCOPES =
  'chat:write,chat:write.public,channels:read,groups:read,im:write,users:read,users:read.email'

export const ACTOR: SlackSessionActor = { orgId: 'org-a', userId: 'user-a', sessionId: 'session-a' }

export function aesKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]) as Promise<CryptoKey>
}

export async function keyring(): Promise<SlackKeyring> {
  return { current: { id: 'k1', key: await aesKey() } }
}

export type Call = Readonly<{
  method: string
  authorization: string | null
  form: Record<string, string> | null
  json: unknown
  redirect: RequestInit['redirect']
}>

/** A Slack answer: a JSON body (status 200 unless set), or a thrown network failure. */
export type Answer =
  Readonly<{ status?: number; body?: unknown; headers?: Record<string, string> }> | 'network'

/** A handler may hold its answer back (a pending promise) to pause the call mid-flight. */
type Handler = (call: Call) => Answer | Promise<Answer>

/** Scripted Web API: each method answers from a queue (shift) or a fixed handler. */
export class FakeSlack {
  readonly calls: Call[] = []
  readonly jwksRequests: Array<RequestInit['redirect']> = []
  jwks: unknown = { keys: [] }
  jwksAnswer: Answer | null = null
  private readonly queues = new Map<string, Answer[]>()
  private readonly handlers = new Map<string, Handler>()

  on(method: string, answer: Answer | Handler): this {
    if (typeof answer === 'function') this.handlers.set(method, answer)
    else this.queues.set(method, [...(this.queues.get(method) ?? []), answer])
    return this
  }

  of(method: string): Call[] {
    return this.calls.filter((call) => call.method === method)
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url === OIDC_JWKS_URL) {
      this.jwksRequests.push(init?.redirect)
      return respond(this.jwksAnswer ?? { body: this.jwks })
    }
    const method = /^https:\/\/slack\.com\/api\/([a-zA-Z0-9.]+)$/.exec(url)?.[1]
    if (!method) throw new Error(`unexpected URL ${url}`)
    const headers = new Headers(init?.headers)
    const text = typeof init?.body === 'string' ? init.body : ''
    const isJson = headers.get('content-type')?.startsWith('application/json') ?? false
    const call: Call = {
      method,
      authorization: headers.get('authorization'),
      form: isJson ? null : Object.fromEntries(new URLSearchParams(text)),
      json: isJson ? JSON.parse(text) : undefined,
      redirect: init?.redirect,
    }
    this.calls.push(call)
    const handler = this.handlers.get(method)
    const answer = handler ? await handler(call) : this.queues.get(method)?.shift()
    if (!answer) throw new Error(`no scripted answer for ${method}`)
    return respond(answer)
  }
}

function respond(answer: Answer): Response {
  if (answer === 'network') throw new TypeError('fetch failed')
  return new Response(JSON.stringify(answer.body ?? {}), {
    status: answer.status ?? 200,
    headers: { 'content-type': 'application/json', ...answer.headers },
  })
}

export function oauthAccess(overrides: Record<string, unknown> = {}, history = false) {
  const scope = history ? `${ALL_SCOPES},channels:history,groups:history` : ALL_SCOPES
  return {
    body: {
      ok: true,
      app_id: APP_ID,
      token_type: 'bot',
      access_token: GENERATED.botCredential,
      scope,
      bot_user_id: 'UBOT',
      team: { id: 'T1', name: 'Workspace One' },
      enterprise: null,
      is_enterprise_install: false,
      authed_user: { id: 'UINSTALLER' },
      ...overrides,
    },
  }
}

export type Harness = Readonly<{
  slack: Slack
  sqlite: Database.Database
  fake: FakeSlack
  audit: SlackAuditEvent[]
  clock: { now: number }
  options: SlackOptions
}>

/** A Package over in-memory D1 with fake Slack, a settable clock and recorded audit events. */
export async function createHarness(overrides: Partial<SlackOptions> = {}): Promise<Harness> {
  const sqlite = new Database(':memory:')
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished)
  // Session expiry follows the database clock, independently of the OAuth test clock.
  const user = sqlite.prepare(
    'INSERT INTO "user" (id, name, email, created_at, updated_at, credential_generation) VALUES (?, ?, ?, 0, 0, ?)',
  )
  user.run('user-a', 'User A', 'user-a@example.test', 1)
  user.run('user-b', 'User B', 'user-b@example.test', 2)
  const organization = sqlite.prepare(
    'INSERT INTO "organization" (id, name, slug, created_at) VALUES (?, ?, ?, 0)',
  )
  organization.run('org-a', 'Organization A', 'org-a')
  organization.run('org-b', 'Organization B', 'org-b')
  organization.run('org-other', 'Other Organization', 'org-other')
  const member = sqlite.prepare(
    'INSERT INTO "member" (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 0)',
  )
  member.run('member-a', 'org-a', 'user-a', 'owner')
  member.run('member-b', 'org-b', 'user-b', 'admin')
  member.run('member-other', 'org-other', 'user-a', 'admin')
  const session = sqlite.prepare(
    'INSERT INTO "session" (id, user_id, token, expires_at, created_at, updated_at, credential_generation) VALUES (?, ?, ?, (unixepoch() + 86400) * 1000, 0, 0, ?)',
  )
  session.run('session-a', 'user-a', 'token-a', 1)
  session.run('session-b', 'user-b', 'token-b', 2)
  const fake = new FakeSlack()
  const audit: SlackAuditEvent[] = []
  const clock = { now: T0 }
  const options: SlackOptions = {
    database: d1,
    deploymentId: DEPLOYMENT,
    oauth: {
      clientId: CLIENT_ID,
      clientSecret: GENERATED.clientCredential,
      expectedAppId: APP_ID,
      installationRedirectUri: INSTALL_REDIRECT,
      userLinkRedirectUri: LINK_REDIRECT,
    },
    keyring: await keyring(),
    fetch: fake.fetch,
    crypto,
    now: () => clock.now,
    audit: async (event) => {
      audit.push(event)
    },
    ...overrides,
  }
  return { slack: createSlack(options), sqlite, fake, audit, clock, options }
}

/** `state` (and `nonce`) of an authorization URL. */
export function flowParams(authorizationUrl: string) {
  const url = new URL(authorizationUrl)
  return { state: url.searchParams.get('state') ?? '', nonce: url.searchParams.get('nonce'), url }
}

/** Installs a workspace for the actor's Organization through the public flow. */
export async function install(
  h: Harness,
  actor: SlackSessionActor = ACTOR,
  access: Record<string, unknown> = {},
) {
  const begun = await h.slack.beginAuthorization({ actor, purpose: 'installation' })
  if (begun.status !== 'ok') throw new Error(`begin failed: ${begun.code}`)
  h.fake.on('oauth.v2.access', oauthAccess(access, h.options.history === true))
  const done = await h.slack.completeAuthorization({
    actor,
    purpose: 'installation',
    callback: { state: flowParams(begun.value.authorizationUrl).state, code: 'install-code' },
  })
  if (done.status !== 'ok') throw new Error(`install failed: ${done.code}`)
  return done.value.installation
}

/** RS256 signing key published at the fixed JWKS URL of the fake. */
export async function oidcSigner(
  fake: FakeSlack,
  kid = 'jwk-1',
): Promise<{
  sign: (claims: JWTPayload, header?: Readonly<{ alg?: string; kid?: string }>) => Promise<string>
}> {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }
  fake.jwks = { keys: [jwk] }
  return {
    sign(claims: JWTPayload, header: Readonly<{ alg?: string; kid?: string }> = {}) {
      return new SignJWT(claims)
        .setProtectedHeader({ alg: header.alg ?? 'RS256', kid: header.kid ?? kid })
        .sign(privateKey)
    },
  }
}

/** Fixed statements over the four Slack tables, for plaintext leak scans. */
const DUMP = [
  'SELECT * FROM slack_installations',
  'SELECT * FROM slack_user_links',
  'SELECT * FROM slack_email_matches',
  'SELECT * FROM slack_oauth_transactions',
] as const

/** Every column of every row in the Slack tables. */
export function dumpSlackTables(sqlite: Database.Database): string {
  return DUMP.map((statement) => JSON.stringify(sqlite.prepare(statement).all())).join('\n')
}
