import { AppError } from '@kit/core'
import { executeD1Batch, type KitD1Database, prepareD1BatchAssertion } from '@kit/db'
import { interpretAdmitResults, planAdmitNotifications } from '@kit/notifications/repos'
import { kitTaskAssignees, kitTasks } from '@kit/tasks/schema'
import { sql } from 'drizzle-orm'
import type { KitDb } from '../../lib/db-type'
import { taskViewers } from '../tasks-audience'
import {
  createAppNotificationPersistencePorts,
  createAppNotificationService,
  deliveryIdentities,
} from './app'
import type { NotificationRuntimePorts } from './service'

/** Persist the task and notification intentions together; the service hands off after commit. */
export async function insertTaskWithNotifications(
  db: KitDb,
  runtime: NotificationRuntimePorts,
  row: typeof kitTasks.$inferInsert,
  assignees: string[],
  terminal: boolean,
): Promise<void> {
  const client = (db as KitDb & { $client: KitD1Database }).$client
  const recipients =
    row.done || terminal
      ? []
      : await taskViewers(db, row.orgId, assignees, row.visibility as 'internal' | 'shared')
  const ports = createAppNotificationPersistencePorts(db)
  const service = createAppNotificationService(db, runtime, {
    ...ports,
    async admit(batch) {
      const plan = planAdmitNotifications(client, batch, await deliveryIdentities(batch))
      const task = db.insert(kitTasks).values(row).toSQL()
      const prefix = [client.prepare(task.sql).bind(...task.params)]
      for (const userId of assignees) {
        const insert = db
          .insert(kitTaskAssignees)
          .values({ orgId: row.orgId, taskId: row.id, userId, createdAt: row.createdAt })
          .toSQL()
        prefix.push(client.prepare(insert.sql).bind(...insert.params))
        prefix.push(
          prepareD1BatchAssertion(
            client,
            sql`NOT EXISTS (
          SELECT 1 FROM member WHERE organization_id = ${row.orgId} AND user_id = ${userId}
        )`,
          ),
        )
      }
      for (const user of batch.users) {
        prefix.push(
          prepareD1BatchAssertion(
            client,
            sql`NOT EXISTS (
          SELECT 1 FROM member AS m
          JOIN organization AS o ON o.id = m.organization_id AND o.status = 'active'
          JOIN organization_roles AS r ON r.organization_id = m.organization_id AND r.key = m.role
          JOIN organization_role_module_grants AS g ON g.role_id = r.id AND g.module_id = 'tasks' AND g.access IN ('read', 'write')
          JOIN organization_modules AS om ON om.organization_id = m.organization_id AND om.module_id = 'tasks' AND om.enabled = 1
          JOIN platform_modules AS pm ON pm.module_id = 'tasks' AND pm.available = 1
          WHERE m.organization_id = ${row.orgId} AND m.user_id = ${user.userId}
            AND (${row.visibility} = 'shared' OR m.role <> 'reader')
        ) OR NOT EXISTS (
          SELECT 1 FROM kit_task_stages WHERE id = ${row.stageId} AND org_id = ${row.orgId}
            AND board_key = ${row.boardKey} AND is_terminal = 0
        )`,
          ),
        )
      }
      const results = await executeD1Batch(client, [...prefix, ...plan.statements])
      return interpretAdmitResults(plan, results.slice(prefix.length))
    },
  })
  try {
    await service.notify({
      orgId: row.orgId,
      type: 'tasks.assigned',
      source: { kind: 'task', id: row.id },
      userIds: recipients,
      actorId: row.createdBy,
      params: { taskTitle: row.title },
    })
  } catch {
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'task_notification_failed',
        code: 'TASK_NOTIFICATION_FAILED',
        orgId: row.orgId,
        taskId: row.id,
      }),
    )
    throw AppError.internal()
  }
}
