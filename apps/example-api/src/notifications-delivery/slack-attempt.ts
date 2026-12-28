import { AppError } from '@kit/core'
import {
  type DeliveryRef,
  resolveOrganizationDestination,
  resolveUserNotification,
} from '@kit/notifications'
import type { DeliveryRow } from '@kit/notifications/repos'
import { createSlackNotificationChannel } from '@kit/slack/notifications'
import { slackInstallations } from '@kit/slack/schema'
import { eq } from 'drizzle-orm'
import type { Env } from '../env'
import type { KitDb } from '../lib/db-type'
import { type NotificationDispatch, notificationDispatch } from '../lib/notifications-dogfood'
import { slackFor, slackOrigin, writeSlackAudit } from '../lib/slack-app'
import { flaggedDestinationIds } from '../lib/slack-destinations'
import { notificationMessages } from '../messages'
import { findBaUserById, findOrgMemberUser } from '../repos/users'
import { createAppNotificationPersistencePorts } from '../services/notifications/app'
import type { DeliveryAttemptResult, PreparedDeliveryAttempt } from './types'

const skipped = (code: string): DeliveryAttemptResult => ({ status: 'skipped', code })
const done = (result: DeliveryAttemptResult): PreparedDeliveryAttempt => ({
  kind: 'done',
  result,
})

export function dispatchFor(row: DeliveryRow): NotificationDispatch {
  const dispatch = notificationDispatch(row.type)
  if ((dispatch.definition.moduleId ?? null) !== row.moduleId)
    throw new Error('Invalid notification definition')
  return dispatch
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
  const { definition } = dispatchFor(row)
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
  const { definition } = dispatchFor(row)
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
): Promise<PreparedDeliveryAttempt> {
  let origin: string
  try {
    origin = slackOrigin(env)
  } catch (error) {
    if (error instanceof AppError) return done(skipped('installation_unavailable'))
    throw error
  }
  const locale = notificationMessages.defaultLocale
  const dispatch = notificationDispatch(row.type)
  const href = new URL(dispatch.sourcePath(row.source), origin).toString()
  const text = dispatch.slack({
    orgId: ref.orgId,
    source: row.source,
    params: row.params,
    locale,
    href,
  })
  if (!text) return done(skipped('payload_invalid'))
  const target = user
    ? {
        kind: 'user' as const,
        user: { id: user.id, email: user.email, emailVerified: user.emailVerified },
      }
    : { kind: 'channel' as const, slackChannelId: slackChannelId ?? '' }
  const slack = await slackFor(env, ref.orgId, (event) => writeSlackAudit(env, event))
  return {
    kind: 'send',
    send: async () => {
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
    },
  }
}

export async function prepareSlackAttempt(
  db: KitDb,
  env: Env,
  ref: DeliveryRef,
  row: DeliveryRow,
): Promise<PreparedDeliveryAttempt> {
  const decision = await gate(db, ref, row)
  if (decision && typeof decision !== 'string') return done(decision)
  if (
    row.destinationId &&
    (await flaggedDestinationIds(db, ref.orgId, [row.destinationId])).has(row.destinationId)
  )
    return done(skipped('destination_invalid'))
  const installation = await activeInstallation(db, ref.orgId)
  if (!installation) return done(skipped('installation_unavailable'))
  const slackChannelId = typeof decision === 'string' ? channelId(decision, installation.id) : null
  if (ref.kind === 'organization' && !slackChannelId) return done(skipped('destination_invalid'))
  const user = row.userId ? await findBaUserById(db, row.userId) : null
  if (ref.kind === 'user' && !user) return done(skipped('identity_unavailable'))
  return post(db, env, ref, row, installation, user, slackChannelId)
}
