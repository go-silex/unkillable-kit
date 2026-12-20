import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import {
  type AdmissionBatch,
  type AdmissionOwnerIdentity,
  interpretAdmitResults,
  planAdmitNotifications,
} from '@kit/notifications/repos'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { createNativeD1 } from '../native-d1.test-support'

it('composes guarded App writes with native Notification admission and deduplication', async () => {
  const { d1, migrate } = await createNativeD1('admission-batch-test')
  await migrate()

  const orgId = 'org-test'
  const now = 1_000
  function appWrite(id: string) {
    const insert = d1
      .prepare(
        'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      )
      .bind(id, 'test', id, id, now, now)
    const assertion = prepareD1BatchAssertion(
      d1,
      sql`NOT EXISTS (SELECT 1 FROM demo_items WHERE id = ${id})`,
    )
    return [insert, assertion]
  }

  async function admitWithAppWrites(attempt: number) {
    const notificationId = `n${attempt}`
    const userDeliveryId = `u_${attempt}`
    const orgDeliveryId = `o_${attempt}`
    const input: AdmissionBatch = {
      orgId,
      type: 'tasks.assigned',
      moduleId: null,
      source: { kind: 'task', id: 'task-test' },
      params: {},
      now,
      users: [
        {
          id: notificationId,
          userId: 'user-test',
          deliveries: [{ id: userDeliveryId, channel: 'email' }],
        },
      ],
      organizations: [{ id: orgDeliveryId, destinationId: 'dest-test', channel: 'slack' }],
    }
    const owner = (
      kind: 'user' | 'organization',
      id: string,
      suffix: number,
    ): AdmissionOwnerIdentity => ({
      ref: { orgId, kind, id },
      workflowId: `nd-v1-${String(suffix).padStart(64, '0')}`,
      admissionDeadlineAt: now + 86_400_000,
    })
    const plan = planAdmitNotifications(d1, input, [
      owner('user', userDeliveryId, 2 * attempt - 1),
      owner('organization', orgDeliveryId, 2 * attempt),
    ])
    const prefix = appWrite(`${attempt}-before`)
    const suffix = appWrite(`${attempt}-after`)
    const results = await executeD1Batch(d1, [...prefix, ...plan.statements, ...suffix])
    // Every preceding statement occupies a result slot, including the assertion.
    expect(results[prefix.length]!.meta.changes).toBe(attempt === 1 ? 1 : 0)
    return interpretAdmitResults(
      plan,
      results.slice(prefix.length, prefix.length + plan.statements.length),
    )
  }

  expect(await admitWithAppWrites(1)).toEqual({
    createdNotificationIds: ['n1'],
    createdDeliveries: [
      { orgId, kind: 'user', id: 'u_1' },
      { orgId, kind: 'organization', id: 'o_1' },
    ],
  })
  // The replay's User Delivery must see the deduped Notification's zero changes, not the App write.
  expect(await admitWithAppWrites(2)).toEqual({
    createdNotificationIds: [],
    createdDeliveries: [],
  })

  const [items, userDeliveries, orgDeliveries] = await d1.batch([
    d1.prepare('SELECT id FROM demo_items ORDER BY id'),
    d1.prepare('SELECT id, notification_id FROM kit_notification_deliveries'),
    d1.prepare('SELECT id FROM kit_notification_organization_deliveries'),
  ])
  expect(items.results).toEqual([
    { id: '1-after' },
    { id: '1-before' },
    { id: '2-after' },
    { id: '2-before' },
  ])
  expect(userDeliveries.results).toEqual([{ id: 'u_1', notification_id: 'n1' }])
  expect(orgDeliveries.results).toEqual([{ id: 'o_1' }])
}, 30_000)
