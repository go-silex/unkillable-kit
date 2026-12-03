import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import {
  type AdmissionBatch,
  type AdmissionOwnerIdentity,
  interpretAdmitResults,
  planAdmitNotifications,
} from '@kit/notifications/repos'
import { sql } from 'drizzle-orm'
import { expect, it, onTestFinished } from 'vitest'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'

it('composes guarded App writes with native Notification admission and deduplication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-admission-batch-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'wrangler.json')
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'admission-batch-test',
      compatibility_date: '2026-07-01',
      d1_databases: [
        { binding: 'DB', database_name: 'admission-batch-test', database_id: 'local' },
      ],
    }),
  )
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath,
    envFiles: [],
    persist: false,
    remoteBindings: false,
  })
  onTestFinished(() => proxy.dispose())
  const d1 = proxy.env.DB
  const migrations = new URL('../../../migrations/', import.meta.url)
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    const statements = unstable_splitSqlQuery(await readFile(new URL(file, migrations), 'utf8'))
    await d1.batch(statements.map((statement) => d1.prepare(statement)))
  }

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
