import { AppError } from '@kit/core'
import {
  type DeliveryRef,
  parseNotificationParams,
  resolveOrganizationDestination,
  resolveUserNotification,
} from '@kit/notifications'
import type { DeliveryRow } from '@kit/notifications/repos'
import { createSlackNotificationChannel } from '@kit/slack/notifications'
import { slackInstallations } from '@kit/slack/schema'
import { eq } from 'drizzle-orm'
import type { Env } from '../env'
import type { KitDb } from '../lib/db-type'
import { notificationsDogfoodRegistry as registry } from '../lib/notifications-dogfood'
import { slackFor, slackOrigin, writeSlackAudit } from '../lib/slack-app'
import { flaggedDestinationIds } from '../lib/slack-destinations'
import { notificationMessages } from '../messages'
import { findBaUserById, findOrgMemberUser } from '../repos/users'
import { createAppNotificationPersistencePorts } from '../services/notifications/app'
import { notificationSourcePath } from '../services/notifications/inbox'
import type { DeliveryAttemptResult } from './types'

const skipped = (code: string): DeliveryAttemptResult => ({ status: 'skipped', code })

function definitionFor(row: DeliveryRow) {
  const definition =
    row.type === 'tasks.assigned'
      ? registry['tasks.assigned']
      : row.type === 'flows.approval_requested'
        ? registry['flows.approval_requested']
        : null
  if (!definition || (definition.moduleId ?? null) !== row.moduleId)
    throw new Error('Invalid notification definition')
  return definition
}

function channelId(externalId: string, installationId: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(externalId)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 'slack') return null
  if (parsed[1] !== installationId || typeof parsed[2] !== 'string') return null
  return /^[CGD][A-Z0-9]{2,63}$/.test(parsed[2]) ? parsed[2] : null
}

function slackText(
  row: DeliveryRow,
  orgId: string,
  href: string,
  locale: 'fr' | 'en',
): string | null {
  const input = { orgId, source: row.source, locale, href }
  if (row.type === 'tasks.assigned') {
    return (
      registry['tasks.assigned'].render.slack?.({
        ...input,
        params: parseNotificationParams(registry['tasks.assigned'], row.params),
      }).text ?? null
    )
  }
  if (row.type !== 'flows.approval_requested') return null
  return (
    registry['flows.approval_requested'].render.slack?.({
      ...input,
      params: parseNotificationParams(registry['flows.approval_requested'], row.params),
    }).text ?? null
  )
}

async function activeInstallation(db: KitDb, orgId: string) {
  const [row] = await db
    .select({
      id: slackInstallations.id,
      generation: slackInstallations.generation,
      status: slackInstallations.status,
    })
    .from(slackInstallations)
    .where(eq(slackInstallations.orgId, orgId))
    .limit(1)
  return row?.status === 'active' ? row : null
}

async function organizationGate(db: KitDb, row: DeliveryRow) {
  const definition = definitionFor(row)
  if (!definition.organizationDestinations) return skipped('type_not_opted_in')
  const ports = createAppNotificationPersistencePorts(db)
  const rules = await ports.rules({ orgId: row.ref.orgId, userIds: [] })
  const destination = (
    await ports.destinations({
      orgId: row.ref.orgId,
      type: row.type,
      ...(definition.moduleId ? { moduleId: definition.moduleId } : {}),
    })
  ).find((item) => item.id === row.destinationId)
  if (!destination) return skipped('destination_invalid')
  const decision = resolveOrganizationDestination({
    typeKey: row.type,
    type: definition,
    channel: 'slack',
    destination: destination.facts,
    deploymentRules: rules.deployment,
  })
  return decision.enabled ? destination.externalId : skipped(decision.reason)
}

async function userGate(db: KitDb, row: DeliveryRow) {
  const definition = definitionFor(row)
  if (!row.userId) return skipped('identity_unavailable')
  const ports = createAppNotificationPersistencePorts(db)
  const rules = await ports.rules({ orgId: row.ref.orgId, userIds: [row.userId] })
  const facts = (
    await ports.recipientAccess({
      orgId: row.ref.orgId,
      userIds: [row.userId],
      ...(definition.moduleId ? { moduleId: definition.moduleId } : {}),
    })
  ).get(row.userId)
  if (!facts) return skipped('notification_access_denied')
  const decision = resolveUserNotification({
    typeKey: row.type,
    type: definition,
    access: facts,
    deploymentRules: rules.deployment,
    organizationRules: rules.organization,
    userRules: rules.users.get(row.userId) ?? [],
  })
  if (!decision.admitted) return skipped('notification_access_denied')
  const slack = decision.external.find((item) => item.channel === 'slack')
  return slack?.enabled ? null : skipped('deployment_locked_off')
}

function gate(db: KitDb, ref: DeliveryRef, row: DeliveryRow) {
  return ref.kind === 'organization' ? organizationGate(db, row) : userGate(db, row)
}

async function post(
  db: KitDb,
  env: Env,
  ref: DeliveryRef,
  row: DeliveryRow,
  installation: { id: string; generation: number },
  user: { id: string; email: string; emailVerified: boolean } | null,
  slackChannelId: string | null,
): Promise<DeliveryAttemptResult> {
  let origin: string
  try {
    origin = slackOrigin(env)
  } catch (error) {
    if (error instanceof AppError) return skipped('installation_unavailable')
    throw error
  }
  const locale = notificationMessages.defaultLocale
  const href = new URL(notificationSourcePath(row), origin).toString()
  const text = slackText(row, ref.orgId, href, locale)
  if (!text) return skipped('payload_invalid')
  const target = user
    ? {
        kind: 'user' as const,
        user: { id: user.id, email: user.email, emailVerified: user.emailVerified },
      }
    : { kind: 'channel' as const, slackChannelId: slackChannelId ?? '' }
  const slack = await slackFor(env, ref.orgId, (event) => writeSlackAudit(env, event))
  const result = await createSlackNotificationChannel({
    slack,
    allowedAppOrigins: [origin],
    readAppUser: (input) => findOrgMemberUser(db, input.orgId, input.userId),
  }).send({
    orgId: ref.orgId,
    deliveryId: ref.id,
    installationId: installation.id,
    generation: installation.generation,
    target,
    message: {
      message: { text },
      link: { href, label: notificationMessages.t(locale).manageNotificationRules },
    },
  })
  if (result.status === 'sent') return { status: 'sent', code: null }
  if (result.status === 'permanent' && result.code === 'identity_unavailable')
    return skipped('identity_unavailable')
  if (result.status === 'permanent') return { status: 'failed', code: result.code }
  return result
}

export async function sendSlackAttempt(
  db: KitDb,
  env: Env,
  ref: DeliveryRef,
  row: DeliveryRow,
): Promise<DeliveryAttemptResult> {
  const decision = await gate(db, ref, row)
  if (decision && typeof decision !== 'string') return decision
  if (
    row.destinationId &&
    (await flaggedDestinationIds(db, ref.orgId, [row.destinationId])).has(row.destinationId)
  )
    return skipped('destination_invalid')
  const installation = await activeInstallation(db, ref.orgId)
  if (!installation) return skipped('installation_unavailable')
  const slackChannelId = typeof decision === 'string' ? channelId(decision, installation.id) : null
  if (ref.kind === 'organization' && !slackChannelId) return skipped('destination_invalid')
  const user = row.userId ? await findBaUserById(db, row.userId) : null
  if (ref.kind === 'user' && !user) return skipped('identity_unavailable')
  return post(db, env, ref, row, installation, user, slackChannelId)
}
