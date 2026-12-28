import { upsertOrgModule, upsertPlatformModule } from '@kit/auth/repos/platform-modules'
import { finishDelivery, loadDelivery } from '@kit/notifications/repos'
import {
  kitNotificationDestinations,
  kitNotificationOrganizationDeliveries,
} from '@kit/notifications/schema'
import { describe, expect, it, vi } from 'vitest'
import type { Env } from '../env'
import * as emailPort from '../lib/email-port'
import { notificationMessages } from '../messages'
import { findBaUserById } from '../repos/users'
import { createAppNotificationService } from '../services/notifications/app'
import { captureMail } from '../test/mail-capture'
import { createRecordingNotificationRuntime } from '../test/notification-runtime'
import {
  createNotificationFixture,
  type NotificationFixture,
} from '../test/notifications/fixture.test-support'
import { sendNotificationAttempt } from './attempt'

// The attempt receives its actual D1-backed KitDb separately; these Worker bindings
// are intentionally unavailable so an accidental dependency fails the test.
function detachedEnv(
  base: NotificationFixture['env'],
  overrides: Partial<Pick<Env, 'CORS_ORIGINS' | 'BETTER_AUTH_URL'>> = {},
): Env {
  return {
    ...base,
    get DB(): never {
      throw new Error('Unexpected Worker DB access')
    },
    get BUCKET(): never {
      throw new Error('Unexpected Worker bucket access')
    },
    ...overrides,
  }
}

async function enableModule(db: NotificationFixture['db'], moduleId: string) {
  await upsertPlatformModule(db, { moduleId, available: true, configJson: null, updatedAt: 1 })
  await upsertOrgModule(db, {
    organizationId: 'org_team',
    moduleId,
    enabled: true,
    updatedAt: 1,
  })
}

describe('live notification attempt', () => {
  it('honors terminal receipts and freshly revoked module access before resolving a port', async () => {
    const f = await createNotificationFixture()
    const env = detachedEnv(f.env)
    const spy = vi.spyOn(emailPort, 'resolveEmailPort')
    try {
      await enableModule(f.db, 'tasks')
      const service = createAppNotificationService(
        f.db,
        createRecordingNotificationRuntime().runtime,
      )
      const created = await service.notify({
        orgId: 'org_team',
        type: 'tasks.assigned',
        source: { kind: 'task', id: 'attempt-test' },
        params: { taskTitle: 'Task' },
        userIds: ['user_team_owner'],
      })
      const refs = await Promise.all(
        created.createdDeliveries.map(async (ref) => ({ ref, row: await loadDelivery(f.db, ref) })),
      )
      const email = refs.find(({ row }) => row?.channel === 'email')
      if (!email?.row) throw new Error('Missing email delivery')
      await upsertOrgModule(f.db, {
        organizationId: 'org_team',
        moduleId: 'tasks',
        enabled: false,
        updatedAt: 2,
      })
      expect(await sendNotificationAttempt(f.db, env, email.ref, email.row.workflowId)).toEqual({
        status: 'skipped',
        code: 'notification_access_denied',
      })
      expect(await loadDelivery(f.db, email.ref)).toMatchObject({
        status: 'pending',
        attemptCount: 0,
      })
      expect(spy).not.toHaveBeenCalled()
      await finishDelivery(f.db, email.ref, { status: 'sent' }, Date.now())
      expect(await sendNotificationAttempt(f.db, env, email.ref, email.row.workflowId)).toEqual({
        status: 'sent',
        code: null,
      })
      const slack = refs.find(({ row }) => row?.channel === 'slack')
      if (!slack?.row) throw new Error('Missing slack delivery')
      expect(await sendNotificationAttempt(f.db, env, slack.ref, slack.row.workflowId)).toEqual({
        status: 'skipped',
        code: 'notification_access_denied',
      })
      expect(await loadDelivery(f.db, slack.ref)).toMatchObject({
        status: 'pending',
        attemptCount: 0,
      })
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
      f.env.close()
    }
  })

  it('hands the recipient an absolute source link on the web origin and the rules link on the auth origin', async () => {
    const f = await createNotificationFixture()
    const env = detachedEnv(f.env, {
      CORS_ORIGINS: 'https://web.example.test,https://other-web.example.test',
      BETTER_AUTH_URL: 'https://auth.example.test/auth',
    })
    try {
      await enableModule(f.db, 'tasks')
      const created = await createAppNotificationService(
        f.db,
        createRecordingNotificationRuntime().runtime,
      ).notify({
        orgId: 'org_team',
        type: 'tasks.assigned',
        source: { kind: 'task', id: 'attempt-success' },
        params: { taskTitle: 'Quarterly review' },
        userIds: ['user_team_owner'],
      })
      const rows = await Promise.all(
        created.createdDeliveries.map(async (ref) => ({ ref, row: await loadDelivery(f.db, ref) })),
      )
      const email = rows.find(({ row }) => row?.channel === 'email')
      if (!email?.row) throw new Error('Missing email delivery')
      const owner = await findBaUserById(f.db, 'user_team_owner')
      if (!owner?.email) throw new Error('Missing owner email')
      const mail = captureMail()
      const now = 1_711_000_000_000
      expect(
        await sendNotificationAttempt(f.db, env, email.ref, email.row.workflowId, () => now),
      ).toEqual({
        status: 'sent',
        code: null,
      })
      expect(await loadDelivery(f.db, email.ref)).toMatchObject({
        status: 'pending',
        attemptCount: 1,
        lastAttemptAt: now,
      })

      expect(mail.count).toBe(1)
      const message = mail.message(owner.email)
      expect(message.subject).toBe(
        notificationMessages.t(notificationMessages.defaultLocale).taskAssigned,
      )
      expect(message.text).toContain('Quarterly review')
      const links = message.text.match(/https?:\/\/[^\s<>"]+/g) ?? []
      expect(links).toContain('https://web.example.test/app/tasks')
      expect(links).toContain('https://auth.example.test/api/me/notification-rules')
    } finally {
      f.env.close()
    }
  })

  it('skips a Slack destination already flagged by destination_invalid', async () => {
    const f = await createNotificationFixture()
    const env = detachedEnv(f.env)
    try {
      await enableModule(f.db, 'flows')
      await f.db.insert(kitNotificationDestinations).values({
        id: 'dest-flag',
        orgId: 'org_team',
        channel: 'slack',
        externalId: '["slack","inst","C012345"]',
        selectorKind: 'type',
        selectorValue: 'flows.approval_requested',
        createdAt: 1,
        updatedAt: 1,
      })
      await f.db.insert(kitNotificationOrganizationDeliveries).values({
        id: 'o_flag',
        orgId: 'org_team',
        destinationId: 'dest-flag',
        channel: 'slack',
        typeKey: 'flows.approval_requested',
        sourceKind: 'flow_approval',
        sourceId: 'prior',
        paramsJson: '{}',
        moduleId: 'flows',
        status: 'failed',
        createdAt: 1,
        workflowId: `nd-v1-${'a'.repeat(64)}`,
        admissionStatus: 'admitted',
        admissionDeadlineAt: 86_400_001,
        errorCode: 'destination_invalid',
        resolvedAt: 1,
        finishedAt: 1,
      })
      const created = await createAppNotificationService(
        f.db,
        createRecordingNotificationRuntime().runtime,
      ).notify({
        orgId: 'org_team',
        type: 'flows.approval_requested',
        source: { kind: 'flow_approval', id: 'next' },
        userIds: [],
        params: {},
      })
      const ref = created.createdDeliveries[0]
      if (!ref) throw new Error('Missing delivery')
      const row = await loadDelivery(f.db, ref)
      if (!row) throw new Error('Missing row')
      expect(await sendNotificationAttempt(f.db, env, ref, row.workflowId)).toEqual({
        status: 'skipped',
        code: 'destination_invalid',
      })
      expect(await loadDelivery(f.db, ref)).toMatchObject({ status: 'pending', attemptCount: 0 })
    } finally {
      f.env.close()
    }
  })
})
