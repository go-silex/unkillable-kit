import * as orgs from '@kit/auth/repos/orgs'
import { AppError } from '@kit/core'
import { resolveOrganizationDestination, type Selector } from '@kit/notifications'
import {
  kitNotificationOrganizationDeliveries as deliveries,
  kitNotificationDestinations,
} from '@kit/notifications/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { createAppNotificationPersistencePorts } from '../services/notifications/app'
import { isModuleEffective } from '../services/platform-modules'
import type { KitDb } from './db-type'
import { isKitModuleId } from './kit-modules'
import { notificationsDogfoodRegistry as registry } from './notifications-dogfood'

/** A destination is flagged once a send recorded `destination_invalid` for it. */
export async function flaggedDestinationIds(
  db: KitDb,
  orgId: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await db
    .select({ id: deliveries.destinationId })
    .from(deliveries)
    .where(
      and(
        eq(deliveries.orgId, orgId),
        inArray(deliveries.destinationId, [...ids]),
        eq(deliveries.errorCode, 'destination_invalid'),
      ),
    )
  return new Set(rows.map((row) => row.id))
}

export async function destinationAddress(
  db: KitDb,
  orgId: string,
  id: string,
): Promise<{ channel: string; externalId: string } | null> {
  const [row] = await db
    .select({
      channel: kitNotificationDestinations.channel,
      externalId: kitNotificationDestinations.externalId,
    })
    .from(kitNotificationDestinations)
    .where(
      and(eq(kitNotificationDestinations.orgId, orgId), eq(kitNotificationDestinations.id, id)),
    )
    .limit(1)
  return row ?? null
}

async function moduleReady(
  db: KitDb,
  orgId: string,
  moduleId: string | undefined,
): Promise<boolean> {
  return !moduleId || (isKitModuleId(moduleId) && (await isModuleEffective(db, orgId, moduleId)))
}

/** Accepts only a selector that can reach an opted-in type under the Deployment ceiling. */
export async function assertSelectorOffered(
  db: KitDb,
  orgId: string,
  channel: string,
  selector: Selector,
): Promise<void> {
  const org = await orgs.findOrgById(db, orgId)
  const rules = await createAppNotificationPersistencePorts(db).rules({ orgId, userIds: [] })
  const candidates = Object.entries(registry).filter(([key, type]) => {
    if (!(type.organizationDestinations && type.channels.includes(channel))) return false
    if (selector.kind === 'type') return key === selector.value
    if (selector.kind === 'category') return type.category === selector.value
    return true
  })
  if (candidates.length === 0) throw AppError.validation('Notification type is not offered')
  for (const [key, type] of candidates) {
    const decision = resolveOrganizationDestination({
      typeKey: key,
      type,
      channel,
      destination: {
        configured: true,
        selector,
        organizationActive: org?.status === 'active',
        moduleEffective: await moduleReady(db, orgId, type.moduleId),
      },
      deploymentRules: rules.deployment,
    })
    if (decision.enabled) return
    if (selector.kind === 'type') break
  }
  throw AppError.validation('Notification type is not offered')
}

export function activeInstallation(orgId: string, installationId: string, generation: number) {
  return sql`exists (
    select 1 from slack_installations
    where org_id = ${orgId}
      and id = ${installationId}
      and generation = ${generation}
      and status = 'active'
  )`
}
