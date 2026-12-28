import { baMember } from '@kit/auth/schema'
import { listInbox } from '@kit/notifications/repos'
import { and, eq } from 'drizzle-orm'
import { flowRuns } from '../db/schema'
import { createAppNotificationService } from '../services/notifications/app'
import { createFlowApprovalNotificationPorts } from '../services/notifications/flow-producer'
import { ORG_ACME, publishWaitingRun } from './flows-fixture.test-support'
import { createRecordingNotificationRuntime } from './notification-runtime'

const yaml = `flows: v0
plan:
  id: notifications-two-gates
permits:
  tools: []
tasks:
  first:
    approve: {}
  second:
    approve: {}
`
export const waiting = JSON.stringify({
  receiptVersion: 1,
  tokensUsed: 0,
  tasks: {
    first: { taskId: 'first', outcome: 'waiting' },
    second: { taskId: 'second', outcome: 'waiting' },
  },
})

export async function setupFlowNotifications() {
  const f = await publishWaitingRun(yaml)
  await f.db
    .update(baMember)
    .set({ role: 'owner' })
    .where(and(eq(baMember.organizationId, ORG_ACME), eq(baMember.userId, 'user_staff')))
  await f.db.update(flowRuns).set({ receiptJson: waiting }).where(eq(flowRuns.id, f.runId))
  const notifications = createAppNotificationService(
    f.db,
    createRecordingNotificationRuntime().runtime,
  )
  const ports = createFlowApprovalNotificationPorts(f.db, notifications)
  const notice = (taskId: string) => ({ orgId: ORG_ACME, runId: f.runId, taskId })
  const inbox = () =>
    listInbox(
      f.db,
      { orgId: ORG_ACME, userId: 'user_staff', readableModuleIds: ['flows'] },
      { unreadOnly: false },
    )
  const post = (path: string, body: object) =>
    f.app.request(
      `/api/flows/runs/${f.runId}${path}`,
      { method: 'POST', headers: f.headers, body: JSON.stringify(body) },
      f.env,
    )
  const decide = (decision: string) => post('/tasks/first/approval', { decision })
  const cancel = () => post('/cancel', {})
  return { ...f, notifications, ports, notice, inbox, decide, cancel }
}
