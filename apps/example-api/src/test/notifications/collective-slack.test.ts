import { upsertOrgModule, upsertPlatformModule } from '@kit/auth/repos/platform-modules'
import { createDestination } from '@kit/notifications/repos'
import {
  kitNotificationDeliveries,
  kitNotificationOrganizationDeliveries,
  kitNotifications,
} from '@kit/notifications/schema'
import { describe, expect, it } from 'vitest'
import { createAppNotificationService } from '../../services/notifications/app'
import { createRecordingNotificationRuntime } from '../notification-runtime'
import { createNotificationFixture } from './fixture.test-support'

const orgId = 'org_team'
const destinationId = 'nd_approval'
const refusedUser = 'user_solo'

describe('collective Slack selection', () => {
  it('selects the configured approval destination once when the only listed user is refused', async () => {
    const { db } = await createNotificationFixture()
    await upsertPlatformModule(db, {
      moduleId: 'flows',
      available: true,
      configJson: null,
      updatedAt: 1,
    })
    await upsertOrgModule(db, {
      organizationId: orgId,
      moduleId: 'flows',
      enabled: true,
      updatedAt: 1,
    })
    await createDestination(db, {
      orgId,
      id: destinationId,
      channel: 'slack',
      externalId: JSON.stringify(['slack', 'inst-approval', 'C012345']),
      selector: { kind: 'type', value: 'flows.approval_requested' },
      now: 1,
      audit: {
        id: 'aud_approval',
        actorUserId: 'user_team_owner',
        orgId,
        targetId: destinationId,
        action: 'slack.destination_created',
        meta: {},
        createdAt: 1,
      },
    })
    const result = await createAppNotificationService(
      db,
      createRecordingNotificationRuntime().runtime,
    ).notify({
      orgId,
      type: 'flows.approval_requested',
      source: { kind: 'flow', id: 'run-1' },
      params: {},
      userIds: [refusedUser],
    })
    const organization = await db.select().from(kitNotificationOrganizationDeliveries)
    const users = await db.select().from(kitNotificationDeliveries)
    const inbox = await db.select().from(kitNotifications)
    expect(result.createdNotificationIds).toEqual([])
    expect(result.createdDeliveries).toEqual([
      { orgId, kind: 'organization', id: organization[0]?.id },
    ])
    expect(organization).toHaveLength(1)
    expect(organization[0]).toMatchObject({
      destinationId,
      channel: 'slack',
      typeKey: 'flows.approval_requested',
      sourceKind: 'flow',
      sourceId: 'run-1',
    })
    expect(users).toEqual([])
    expect(inbox).toEqual([])
  })
})
