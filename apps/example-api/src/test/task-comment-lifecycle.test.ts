import { kitComments } from '@kit/comments/schema'
import { kitTasks } from '@kit/tasks/schema'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { createCommentForOrg } from '../services/comments'
import { type ApiEnv, createSeededDemoApi, loginCookie, sessionHeaders } from './api-fixture'

const ORG = 'org_acme'
const STAFF = 'user_staff'

type Comment = typeof kitComments.$inferSelect

async function fixture() {
  const { app, env, db } = await createSeededDemoApi({
    seed: { notes: true, environment: 'test' },
  })
  const headers = sessionHeaders(
    await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD),
    ORG,
  )
  const request = async (path: string, method: string, body?: object) =>
    app.request(path, { method, headers, body: JSON.stringify(body) }, env)

  return {
    env,
    db,
    request,
    async createTask() {
      const response = await request('/api/tasks', 'POST', {
        title: 'Lifecycle task',
        boardKey: 'main',
        visibility: 'shared',
      })
      expect(response.status).toBe(201)
      const { task } = (await response.json()) as { task: { id: string } }
      return task.id
    },
    postComment: (id: string, body: string) =>
      request(`/api/tasks/${id}/comments`, 'POST', { body, visibility: 'shared' }),
    deleteTask: (id: string) => request(`/api/tasks/${id}`, 'DELETE'),
    taskRows: (id: string) => db.select().from(kitTasks).where(eq(kitTasks.id, id)),
    commentRows: (id: string) => db.select().from(kitComments).where(eq(kitComments.targetId, id)),
  }
}

// Delay one INSERT at the binding boundary; the original bound statement still runs in SQLite.
// Pausing after it returns holds the response to the app, not the database write.
async function withPausedCommentWrite<T>(
  d1: ApiEnv['DB'],
  phase: 'before' | 'after',
  start: () => Promise<T>,
  during: () => Promise<void>,
): Promise<T> {
  // The app's ES2022 types do not provide Promise.withResolvers.
  let reached!: () => void
  let resume!: () => void
  const atWrite = new Promise<void>((resolve) => {
    reached = resolve
  })
  const paused = new Promise<void>((resolve) => {
    resume = resolve
  })
  let claimed = false
  async function around<R>(run: () => Promise<R>): Promise<R> {
    if (claimed) return run()
    claimed = true
    if (phase === 'before') {
      reached()
      await paused
    }
    const result = await run()
    if (phase === 'after') {
      reached()
      await paused
    }
    return result
  }

  const prepare = d1.prepare.bind(d1)
  const spy = vi.spyOn(d1, 'prepare').mockImplementation((query) => {
    const statement = prepare(query)
    if (!/^\s*insert\s+into\s+["`]?kit_comments\b/i.test(query)) return statement
    const bind = statement.bind.bind(statement)
    statement.bind = (...values) => {
      const bound = bind(...values)
      const { first, all, raw, run } = bound
      bound.first = <R>() => around(() => first<R>())
      bound.all = () => around(all)
      bound.raw = <R>() => around(() => raw<R>())
      bound.run = () => around(run)
      return bound
    }
    return statement
  })
  const pending = Promise.resolve().then(start)
  try {
    expect(
      await Promise.race([atWrite.then(() => 'paused'), pending.then(() => 'finished')]),
      'comment creation must reach the write barrier before it settles',
    ).toBe('paused')
    await during()
  } finally {
    resume()
    spy.mockRestore()
    await pending
  }
  return pending
}

it('returns and logs a safe internal error when comment storage rejects a write', async () => {
  const f = await fixture()
  const id = await f.createTask()
  const comment = 'Example task comment'
  await f.env.DB.exec(
    "CREATE TRIGGER reject_comment_write BEFORE INSERT ON kit_comments BEGIN SELECT RAISE(ABORT, 'Example task comment'); END",
  )

  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const response = await f.postComment(id, comment)
    expect(response.status).toBe(500)
    const requestId = response.headers.get('x-request-id')
    expect(requestId).toMatch(/^req_/)
    expect(await response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
      requestId,
    })
    expect(log).toHaveBeenCalledTimes(1)
    const line = log.mock.calls[0]?.[0]
    expect(JSON.parse(line)).toMatchObject({
      code: 'INTERNAL_ERROR',
      msg: 'Task comment insert failed',
      requestId,
    })
    expect(line).not.toContain(comment)
    expect(await f.commentRows(id)).toEqual([])
  } finally {
    log.mockRestore()
  }
})

it.each([
  {
    table: 'kit_tasks',
    trigger: `CREATE TRIGGER reject_lifecycle_delete BEFORE DELETE ON kit_tasks
      BEGIN SELECT RAISE(ABORT, 'synthetic deletion failure'); END`,
  },
  {
    table: 'kit_comments',
    // Fail only after the parent has been deleted, to exercise rollback of the earlier write.
    trigger: `CREATE TRIGGER reject_lifecycle_delete BEFORE DELETE ON kit_comments
      WHEN OLD.target_type = 'task' AND NOT EXISTS (
        SELECT 1 FROM kit_tasks WHERE id = OLD.target_id AND org_id = OLD.org_id
      )
      BEGIN SELECT RAISE(ABORT, 'synthetic deletion failure'); END`,
  },
])(
  'preserves the task and discussion when deleting from $table fails, then allows a retry',
  async ({ trigger }) => {
    const f = await fixture()
    const id = await f.createTask()
    expect((await f.postComment(id, 'Original discussion')).status).toBe(201)
    const tasks = await f.taskRows(id)
    const comments = await f.commentRows(id)
    expect(tasks).toMatchObject([{ id, orgId: ORG }])
    expect(comments).toMatchObject([
      { body: 'Original discussion', orgId: ORG, targetType: 'task' },
    ])

    await f.env.DB.exec(trigger)
    expect((await f.deleteTask(id)).status).toBe(500)
    expect(await f.taskRows(id)).toEqual(tasks)
    expect(await f.commentRows(id)).toEqual(comments)

    await f.env.DB.exec('DROP TRIGGER reject_lifecycle_delete')
    expect((await f.deleteTask(id)).status).toBe(200)
    expect(await f.taskRows(id)).toEqual([])
    expect(await f.commentRows(id)).toEqual([])
  },
)

it('rejects admission when the task deletion commits before the comment write', async () => {
  const f = await fixture()
  const id = await f.createTask()
  const response = await withPausedCommentWrite(
    f.env.DB,
    'before',
    () => f.postComment(id, 'Too late'),
    async () => {
      expect((await f.deleteTask(id)).status).toBe(200)
      expect(await f.taskRows(id)).toEqual([])
    },
  )
  expect(response.status).toBe(404)
  expect(await f.commentRows(id)).toEqual([])
})

it('returns the inserted comment when deletion commits before the insert result reaches the app', async () => {
  const f = await fixture()
  const id = await f.createTask()
  const body = 'Committed comment'
  let committed: Comment | undefined
  const response = await withPausedCommentWrite(
    f.env.DB,
    'after',
    () => f.postComment(id, body),
    async () => {
      const rows = await f.commentRows(id)
      expect(rows).toMatchObject([{ orgId: ORG, authorId: STAFF, body, targetType: 'task' }])
      committed = rows[0]
      expect((await f.deleteTask(id)).status).toBe(200)
      expect(await f.taskRows(id)).toEqual([])
      expect(await f.commentRows(id)).toEqual([])
    },
  )
  expect(response.status).toBe(201)
  const { comment } = (await response.json()) as { comment: Comment }
  expect(comment).toEqual(committed)
  expect(await f.commentRows(id)).toEqual([])
})

it('admits only in the owning organization and rechecks external visibility at the write', async () => {
  const f = await fixture()
  const id = await f.createTask()
  // The service accepts the resolved audience; the dogfood reader role has no HTTP write grant.
  const external = (body: string) =>
    createCommentForOrg(f.db, ORG, 'user_team_owner', 'external', {
      targetType: 'task',
      targetId: id,
      body,
    })
  const shared = await external('Visible to external')
  expect(shared).toMatchObject({ orgId: ORG, targetId: id, visibility: 'shared' })
  await expect(
    createCommentForOrg(f.db, 'org_team', 'user_team_owner', 'staff', {
      targetType: 'task',
      targetId: id,
      body: 'Different organization',
    }),
  ).rejects.toMatchObject({ status: 404 })

  await withPausedCommentWrite(
    f.env.DB,
    'before',
    () => expect(external('No longer visible')).rejects.toMatchObject({ status: 404 }),
    async () => {
      const patched = await f.request(`/api/tasks/${id}`, 'PATCH', { visibility: 'internal' })
      expect(patched.status).toBe(200)
      expect(await f.taskRows(id)).toMatchObject([{ visibility: 'internal' }])
    },
  )
  expect(await f.commentRows(id)).toEqual([shared])

  const response = await f.postComment(id, 'Staff can still comment')
  expect(response.status).toBe(201)
  const { comment } = (await response.json()) as { comment: Comment }
  expect(comment).toMatchObject({ body: 'Staff can still comment', targetId: id, authorId: STAFF })
  const rows = await f.commentRows(id)
  expect(rows).toHaveLength(2)
  expect(rows).toEqual(expect.arrayContaining([shared, comment]))
})

it('keeps the project discussion with a matching ID and accepts more comments without a task', async () => {
  const f = await fixture()
  const id = await f.createTask()
  const projectComment = (body: string) =>
    createCommentForOrg(f.db, ORG, STAFF, 'staff', { targetType: 'project', targetId: id, body })
  const original = await projectComment('Original project discussion')
  expect(original).toMatchObject({ targetType: 'project', targetId: id })

  expect((await f.deleteTask(id)).status).toBe(200)
  expect(await f.taskRows(id)).toEqual([])
  expect(await f.commentRows(id)).toEqual([original])

  const next = await projectComment('New project comment')
  expect(next).toMatchObject({ targetType: 'project', targetId: id, body: 'New project comment' })
  const rows = await f.commentRows(id)
  expect(rows).toHaveLength(2)
  expect(rows).toEqual(expect.arrayContaining([original, next]))
})
