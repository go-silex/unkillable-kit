import { baUser } from '@kit/auth/schema'
import { AppError } from '@kit/core'
import { createDb } from '@kit/db'
import {
  createSlack,
  type Slack,
  type SlackAuditEvent,
  type SlackFailure,
  type SlackOutcome,
} from '@kit/slack'
import { eq } from 'drizzle-orm'
import type { Env } from '../env'

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/

function unconfigured(): never {
  throw AppError.integrationNotConfigured('Slack is not configured')
}

/** HTTPS origin with no path, user or query. The route never redirects elsewhere. */
export function slackOrigin(env: Env): string {
  const raw = env.SLACK_PUBLIC_ORIGIN
  if (!(raw && URL.canParse(raw))) unconfigured()
  const url = new URL(raw)
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname !== '/'
  )
    unconfigured()
  return url.origin
}

function keyBytes(value: string | undefined): Uint8Array | null {
  if (!value) return null
  try {
    const raw = Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
    return raw.byteLength === 32 ? raw : null
  } catch {
    return null
  }
}

async function importKey(
  id: string | undefined,
  material: string | undefined,
): Promise<CryptoKey | null> {
  const raw = keyBytes(material)
  if (!(id && KEY_ID.test(id) && raw)) return null
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function slackFor(
  env: Env,
  orgId: string,
  audit: (event: SlackAuditEvent) => Promise<void>,
): Promise<Slack> {
  if (orgId !== encodeURIComponent(orgId)) throw AppError.validation('Invalid request')
  const origin = slackOrigin(env)
  const current = await importKey(env.SLACK_KEY_ID, env.SLACK_KEY)
  if (
    !(
      env.SLACK_CLIENT_ID &&
      env.SLACK_CLIENT_SECRET &&
      env.SLACK_APP_ID &&
      env.SLACK_DEPLOYMENT_ID &&
      current &&
      env.SLACK_KEY_ID
    )
  )
    unconfigured()
  const previous = await importKey(env.SLACK_KEY_PREVIOUS_ID, env.SLACK_KEY_PREVIOUS)
  try {
    return createSlack({
      database: env.DB,
      deploymentId: env.SLACK_DEPLOYMENT_ID,
      oauth: {
        clientId: env.SLACK_CLIENT_ID,
        clientSecret: env.SLACK_CLIENT_SECRET,
        expectedAppId: env.SLACK_APP_ID,
        installationRedirectUri: `${origin}/api/orgs/${orgId}/slack/installation/callback`,
        userLinkRedirectUri: `${origin}/api/orgs/${orgId}/slack/me/link/callback`,
      },
      keyring: {
        current: { id: env.SLACK_KEY_ID, key: current },
        ...(previous && env.SLACK_KEY_PREVIOUS_ID
          ? { previous: { id: env.SLACK_KEY_PREVIOUS_ID, key: previous } }
          : {}),
      },
      fetch,
      crypto,
      now: () => Date.now(),
      audit,
    })
  } catch {
    unconfigured()
  }
}

export function raise<T>(outcome: SlackOutcome<T>): T {
  if (outcome.status === 'ok') return outcome.value
  throw slackError(outcome)
}

function slackError(failure: SlackFailure): AppError {
  switch (failure.code) {
    case 'installation_unavailable':
      return AppError.notFound()
    case 'workspace_conflict':
      return AppError.conflict('Workspace conflict')
    case 'flow_invalid':
    case 'destination_invalid':
    case 'payload_invalid':
    case 'identity_invalid':
      return AppError.validation('Invalid request')
    case 'rate_limited':
      return AppError.rateLimited(
        'Too many requests',
        failure.status === 'retryable'
          ? { retryAfterSeconds: failure.retryAfterSeconds }
          : undefined,
      )
    case 'configuration_invalid':
    case 'secret_unavailable':
      return AppError.integrationNotConfigured('Slack is not configured')
    case 'auth_revoked':
    case 'auth_indeterminate':
    case 'token_expired':
    case 'missing_scope':
      return AppError.forbidden('Slack credential is not usable')
    default:
      return AppError.internal()
  }
}

export async function writeSlackAudit(env: Env, event: SlackAuditEvent): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO audit_events (id, created_at, actor_user_id, action, target_type, target_id, org_id, meta_json)
     VALUES (?, ?, ?, ?, 'slack.installation', ?, ?, ?)`,
  )
    .bind(
      `evt_${crypto.randomUUID()}`,
      Date.now(),
      event.actorUserId,
      event.action,
      event.installationId,
      event.orgId,
      JSON.stringify({
        ...event.meta,
        ...(event.subjectUserId === undefined ? {} : { subjectUserId: event.subjectUserId }),
      }),
    )
    .run()
}

export async function sessionUser(env: Env, userId: string) {
  const [row] = await createDb(env.DB, { baUser })
    .select({ email: baUser.email, emailVerified: baUser.emailVerified })
    .from(baUser)
    .where(eq(baUser.id, userId))
    .limit(1)
  return row ?? null
}
