import * as auditRepo from '@kit/auth/repos/audit'
import { baMember } from '@kit/auth/schema'
import { kitNotificationDeliveries, kitNotifications } from '@kit/notifications/schema'
import { kitTasks } from '@kit/tasks/schema'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNotificationFixture, type NotificationFixture } from './fixture.test-support'

describe('task lifecycle HTTP fixture', () => {
  let f: NotificationFixture
  const org = 'org_acme'
  const recipient = 'user_team_owner'

  beforeEach(async () => {
    f = await createNotificationFixture()
  })
  afterEach(() => {
    f.env.close()
  })

  async function request(path: string, method: string, body?: object) {
    return f.app.request(
      path,
      {
        method,
        headers: await f.headersFor('user_staff', org),
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      f.env,
    )
  }
  async function create(assigneeIds = [recipient], visibility = 'shared') {
    const response = await request('/api/tasks', 'POST', {
      title: 'Lifecycle',
      boardKey: 'main',
      visibility,
      assigneeIds,
    })
    expect(response.status).toBe(201)
    return ((await response.json()) as { task: { id: string; stageId: string } }).task
  }
  async function patch(id: string, body: object) {
    const response = await request(`/api/tasks/${id}`, 'PATCH', body)
    expect(response.status).toBe(200)
  }
  async function notices(id: string) {
    return f.db.select().from(kitNotifications).where(eq(kitNotifications.sourceId, id))
  }

  describe('task notification lifecycle', () => {
    it('excludes the assigning actor, deduplicates and resolves on unassignment, completion and deletion', async () => {
      const task = await create([recipient, recipient, 'user_staff'])
      let rows = await notices(task.id)
      expect(rows.map((row) => row.userId)).toEqual([recipient])
      const deliveries = await f.db
        .select()
        .from(kitNotificationDeliveries)
        .where(eq(kitNotificationDeliveries.notificationId, rows[0]!.id))
      await patch(task.id, { assigneeIds: [recipient, 'user_staff'] })
      expect(await notices(task.id)).toHaveLength(1)
      expect(
        await f.db
          .select()
          .from(kitNotificationDeliveries)
          .where(eq(kitNotificationDeliveries.notificationId, rows[0]!.id)),
      ).toEqual(deliveries)
      await patch(task.id, { assigneeIds: ['user_staff'] })
      rows = await notices(task.id)
      expect(rows[0]!.resolvedAt).not.toBeNull()
      await patch(task.id, { assigneeIds: [recipient] })
      rows = await notices(task.id)
      expect(rows).toHaveLength(2)
      expect(rows.filter((row) => row.resolvedAt === null)).toHaveLength(1)
      await patch(task.id, { done: true })
      expect((await notices(task.id)).every((row) => row.resolvedAt !== null)).toBe(true)
      await patch(task.id, { done: false })
      expect(await notices(task.id)).toHaveLength(2)
      await patch(task.id, { assigneeIds: [] })
      await patch(task.id, { assigneeIds: [recipient] })
      expect((await notices(task.id)).filter((row) => row.resolvedAt === null)).toHaveLength(1)
      expect((await request(`/api/tasks/${task.id}`, 'DELETE')).status).toBe(200)
      expect((await notices(task.id)).every((row) => row.resolvedAt !== null)).toBe(true)
    })

    it('resolves a terminal stage even when done is explicitly false', async () => {
      const task = await create()
      const response = await request('/api/tasks/stages?boardKey=main', 'GET')
      expect(response.status).toBe(200)
      const { stages } = (await response.json()) as {
        stages: { id: string; isTerminal: boolean }[]
      }
      const terminal = stages.find((stage) => stage.isTerminal)!
      await patch(task.id, { stageId: terminal.id, done: false })
      expect((await notices(task.id))[0]!.resolvedAt).not.toBeNull()
      await patch(task.id, { stageId: task.stageId, done: false })
      expect(await notices(task.id)).toHaveLength(1)
    })

    it('does not notify an assigned reader of an internal task and rejects foreign assignees', async () => {
      await f.db.insert(baMember).values({
        id: 'task_reader_member',
        organizationId: org,
        userId: 'user_team_reader',
        role: 'reader',
        createdAt: new Date(),
      })
      const internal = await create(['user_team_reader'], 'internal')
      expect(await notices(internal.id)).toEqual([])
      const response = await request('/api/tasks', 'POST', {
        title: 'Foreign',
        boardKey: 'main',
        visibility: 'shared',
        assigneeIds: ['user_solo'],
      })
      expect(response.status).toBe(400)
    })
  })
})

describe('task producer HTTP fixture', () => {
  let f: NotificationFixture

  beforeEach(async () => {
    f = await createNotificationFixture()
  })
  afterEach(() => {
    f.env.close()
  })

  describe('task assignment notifications over HTTP', () => {
    it('creates an inbox notification for the assigned recipient', async () => {
      const response = await f.app.request(
        '/api/tasks',
        {
          method: 'POST',
          headers: await f.headersFor('user_staff', 'org_acme'),
          body: JSON.stringify({
            title: 'Assigned through HTTP',
            boardKey: 'main',
            visibility: 'shared',
            assigneeIds: ['user_team_owner'],
          }),
        },
        f.env,
      )
      expect(response.status).toBe(201)
      const { task } = (await response.json()) as { task: { id: string } }
      const inbox = await f.app.request(
        '/api/orgs/org_acme/notifications',
        {
          headers: await f.headersFor('user_team_owner', 'org_acme'),
        },
        f.env,
      )
      expect(inbox.status).toBe(200)
      const page = (await inbox.json()) as {
        items: { type: string; source: { kind: string; id: string } }[]
      }
      expect(page.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'tasks.assigned',
            source: { kind: 'task', id: task.id },
          }),
        ]),
      )
    })

    it('uses the represented user as the notification actor for a delegated assignment', async () => {
      const admin = await f.headersFor('user_super', 'org_acme')
      const actor = await f.headersFor('user_staff', 'org_acme')
      const subject = await f.headersFor('user_team_owner', 'org_acme')
      const grant = await f.app.request(
        '/api/admin/impersonation/permissions',
        {
          method: 'PATCH',
          headers: { ...admin, 'X-Impersonation-Id': 'none' },
          body: JSON.stringify({ role: 'staff', read: true, write: true }),
        },
        f.env,
      )
      expect(grant.status).toBe(200)
      const started = await f.app.request(
        '/api/impersonation/start',
        {
          method: 'POST',
          headers: { ...actor, 'X-Impersonation-Id': 'none' },
          body: JSON.stringify({
            organizationId: 'org_acme',
            subjectUserId: 'user_team_owner',
            mode: 'write',
          }),
        },
        f.env,
      )
      expect(started.status).toBe(200)
      const { impersonation } = (await started.json()) as { impersonation: { id: string } }
      const created = await f.app.request(
        '/api/tasks',
        {
          method: 'POST',
          headers: { ...actor, 'X-Impersonation-Id': impersonation.id },
          body: JSON.stringify({
            title: 'Delegated assignment',
            boardKey: 'main',
            visibility: 'shared',
            assigneeIds: ['user_staff', 'user_team_owner'],
          }),
        },
        f.env,
      )
      expect(created.status).toBe(201)
      const { task } = (await created.json()) as { task: { id: string } }
      const stopped = await f.app.request(
        '/api/impersonation/stop',
        {
          method: 'POST',
          headers: { ...actor, 'X-Impersonation-Id': impersonation.id },
          body: JSON.stringify({ impersonationId: impersonation.id }),
        },
        f.env,
      )
      expect(stopped.status).toBe(200)

      const inbox = async (headers: Record<string, string>) => {
        const response = await f.app.request('/api/orgs/org_acme/notifications', { headers }, f.env)
        expect(response.status).toBe(200)
        const page = (await response.json()) as {
          items: { type: string; source: { kind: string; id: string } }[]
        }
        return page.items.filter(
          (item) => item.type === 'tasks.assigned' && item.source.id === task.id,
        )
      }
      expect(await inbox(actor)).toHaveLength(1)
      expect(await inbox(subject)).toHaveLength(0)
    })
  })
})

describe('task failure HTTP', () => {
  let f: NotificationFixture
  beforeEach(async () => {
    f = await createNotificationFixture()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    f.env.close()
  })

  it('returns a safe HTTP failure after audit and admission fail, retaining the committed task', async () => {
    const headers = await f.headersFor('user_staff', 'org_acme')
    await f.db.run(
      sql.raw(
        "CREATE TRIGGER fail_task_notice BEFORE INSERT ON kit_notifications BEGIN SELECT RAISE(ABORT, 'secret-admission-error'); END",
      ),
    )
    const auditFixture = 'audit-diagnostic-fixture-8e7c24'
    vi.spyOn(auditRepo, 'insertAuditEvent').mockRejectedValue(new Error(auditFixture))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await f.app.request(
      '/api/tasks',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          title: 'private-task-title',
          boardKey: 'main',
          visibility: 'shared',
          assigneeIds: ['user_team_owner'],
        }),
      },
      f.env,
    )
    expect(response.status).toBe(500)
    const body = await response.text()
    expect(body).not.toContain('secret-admission-error')
    expect(body.includes(auditFixture)).toBe(false)
    expect(body).not.toContain('private-task-title')
    const logs = JSON.stringify(log.mock.calls)
    expect(logs).toContain('task_notification_failed')
    expect(logs).not.toContain('secret-admission-error')
    expect(logs).not.toContain('private-task-title')
    expect(logs.includes(auditFixture)).toBe(false)
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual({
      level: 'error',
      msg: 'audit_append_failed',
      action: 'task.create',
      requestId: 'unknown',
    })
    const tasks = await f.db.select().from(kitTasks).where(eq(kitTasks.title, 'private-task-title'))
    expect(tasks).toHaveLength(1)
    expect(
      await f.db.select().from(kitNotifications).where(eq(kitNotifications.sourceId, tasks[0]!.id)),
    ).toEqual([])
  })
})
