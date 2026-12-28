import { corsAllowlist } from '@kit/auth'
import { assertSafeTokenHref } from '@kit/email'
import {
  type DeliveryRef,
  type RegistryEntry,
  renderNotificationEmail,
  resolveUserNotification,
} from '@kit/notifications'
import { type DeliveryRow, loadDelivery, recordAttempt } from '@kit/notifications/repos'
import type { Env } from '../env'
import type { KitDb } from '../lib/db-type'
import { resolveEmailPort } from '../lib/email-port'
import type { NotificationDispatch } from '../lib/notifications-dogfood'
import { notificationMessages } from '../messages'
import { findBaUserById } from '../repos/users'
import { createAppNotificationPersistencePorts } from '../services/notifications/app'
import { createNotificationEmailChannel } from './email-channel'
import { dispatchFor, prepareSlackAttempt } from './slack-attempt'
import {
  type DeliveryAttemptResult,
  deliveryOutcomeSchema,
  type PreparedDeliveryAttempt,
} from './types'

const missing: DeliveryAttemptResult = { status: 'skipped', code: 'delivery_missing' }

function terminal(row: DeliveryRow): DeliveryAttemptResult | null {
  if (row.status === 'pending') return null
  return deliveryOutcomeSchema.parse({ status: row.status, code: row.errorCode })
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function links(env: Env, row: DeliveryRow, dispatch: NotificationDispatch) {
  const origins = corsAllowlist(env)
  const base = origins[0]
  if (!base) throw new Error('Missing web origin')
  const href = assertSafeTokenHref(new URL(dispatch.sourcePath(row.source), base).toString(), {
    allowedOrigins: origins,
  })
  const configured = env.BETTER_AUTH_URL
  if (!configured || hasControlCharacters(configured)) throw new Error('Invalid auth URL')
  const auth = new URL(configured)
  if ((auth.protocol !== 'https:' && auth.protocol !== 'http:') || auth.username || auth.password)
    throw new Error('Invalid auth URL')
  const manageRulesHref = assertSafeTokenHref(
    new URL('/api/me/notification-rules', auth.origin).toString(),
    {
      allowedOrigins: [auth.origin],
    },
  )
  return { href, manageRulesHref }
}

async function emailAllowed(
  db: KitDb,
  row: DeliveryRow,
  userId: string,
  definition: RegistryEntry,
) {
  const ports = createAppNotificationPersistencePorts(db)
  const access = await ports.recipientAccess({
    orgId: row.ref.orgId,
    userIds: [userId],
    moduleId: definition.moduleId,
  })
  const facts = access.get(userId)
  if (!facts) throw new Error('Missing access facts')
  const rules = await ports.rules({ orgId: row.ref.orgId, userIds: [userId] })
  const decision = resolveUserNotification({
    typeKey: row.type,
    type: definition,
    access: facts,
    deploymentRules: rules.deployment,
    organizationRules: rules.organization,
    userRules: rules.users.get(userId) ?? [],
  })
  return (
    decision.admitted && decision.external.some((item) => item.channel === 'email' && item.enabled)
  )
}

async function currentReceipt(
  db: KitDb,
  ref: DeliveryRef,
  expectedWorkflowId: string,
): Promise<DeliveryAttemptResult> {
  const current = await loadDelivery(db, ref)
  if (!current) return missing
  if (current.workflowId !== expectedWorkflowId) throw new Error('Delivery identity mismatch')
  const actual = terminal(current)
  if (actual) return actual
  throw new Error('Attempt compare-and-set failed')
}

function heldRetry(
  row: { retryNotBefore: number | null },
  now: number,
): DeliveryAttemptResult | null {
  if (row.retryNotBefore === null || now >= row.retryNotBefore) return null
  const remaining = Math.max(1, Math.ceil((row.retryNotBefore - now) / 1_000))
  return {
    status: 'retryable',
    code: 'rate_limited',
    retryAfterSeconds: Math.min(86_400, remaining),
  }
}

export async function sendNotificationAttempt(
  db: KitDb,
  env: Env,
  ref: DeliveryRef,
  expectedWorkflowId: string,
  now: () => number = Date.now,
): Promise<DeliveryAttemptResult> {
  const row = await loadDelivery(db, ref)
  if (!row) return missing
  if (row.workflowId !== expectedWorkflowId) throw new Error('Delivery identity mismatch')
  const existing = terminal(row)
  if (existing) return existing
  const held = heldRetry(row, now())
  if (held) return held
  const prepared =
    row.channel === 'slack'
      ? await prepareSlackAttempt(db, env, ref, row)
      : await prepareEmailAttempt(db, env, ref, row)
  if (prepared.kind === 'done') return prepared.result
  if (!(await recordAttempt(db, ref, now()))) return currentReceipt(db, ref, expectedWorkflowId)
  return prepared.send()
}

const done = (result: DeliveryAttemptResult): PreparedDeliveryAttempt => ({
  kind: 'done',
  result,
})

async function prepareEmailAttempt(
  db: KitDb,
  env: Env,
  ref: DeliveryRef,
  row: DeliveryRow,
): Promise<PreparedDeliveryAttempt> {
  if (ref.kind !== 'user' || row.channel !== 'email' || !row.userId)
    throw new Error('Delivery channel not enabled')
  const dispatch = dispatchFor(row)
  dispatch.parseParams(row.params)
  if (row.resolvedAt !== null) return done({ status: 'skipped', code: 'notification_resolved' })
  if (!(await emailAllowed(db, row, row.userId, dispatch.definition)))
    return done({ status: 'skipped', code: 'notification_access_denied' })
  const user = await findBaUserById(db, row.userId)
  if (!(user?.email && user.emailVerified))
    return done({ status: 'skipped', code: 'email_address_unavailable' })
  const to = user.email
  const locale = notificationMessages.defaultLocale
  const copy = notificationMessages.t(locale)
  const { href, manageRulesHref } = links(env, row, dispatch)
  const content = dispatch.email({
    orgId: ref.orgId,
    source: row.source,
    params: row.params,
    locale,
    href,
  })
  const rendered = renderNotificationEmail({
    content,
    manageRulesHref,
    copy: { brand: copy.emailBrand, manageRulesLabel: copy.manageNotificationRules },
  })
  const port = resolveEmailPort(env)
  return {
    kind: 'send',
    send: async () => {
      const result = await createNotificationEmailChannel(port, env.EMAIL_TRANSPORT).send({
        orgId: ref.orgId,
        to,
        content: rendered,
      })
      if (result.status === 'sent') return { status: 'sent', code: null }
      if (result.status === 'permanent') return { status: 'failed', code: result.code }
      return result
    },
  }
}
