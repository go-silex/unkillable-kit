import * as tasksRepo from '@kit/tasks/repos'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { createSeededDemoApi, sessionHeaders } from '../api-fixture'
import { businessSessionCookie } from '../business-session.test-support'

/** Loose: unlisted fields stay, so comparing two reads covers the whole task. */
const taskBody = z.object({
  task: z.looseObject({ id: z.string(), stageId: z.string(), done: z.boolean() }),
})
const stagesBody = z.object({
  stages: z.array(z.object({ id: z.string(), isTerminal: z.boolean() })),
})

const roadmapShipped = { boardKey: 'roadmap', stageId: 'stage_roadmap_shipped' }

/** A signed-in org_acme client: every outcome below is what it reads back over HTTP. */
async function taskClient() {
  const { app, env, db } = await createSeededDemoApi({
    seed: { notes: true, environment: 'test' },
  })
  const headers = sessionHeaders(await businessSessionCookie(env, 'staff@kit.local'), 'org_acme')
  const get = (path: string) => app.request(path, { headers }, env)
  return {
    get,
    /** No route creates a board: a second one of the same org goes through the tasks repo. */
    addRoadmapBoard: () =>
      tasksRepo.insertStage(db, {
        id: roadmapShipped.stageId,
        orgId: 'org_acme',
        boardKey: roadmapShipped.boardKey,
        label: 'Shipped',
        position: 0,
        isDefault: true,
        isTerminal: true,
        createdAt: 1,
        updatedAt: 1,
      }),
    async create(fields: object) {
      const body = JSON.stringify({ title: 'Task', boardKey: 'main', ...fields })
      const res = await app.request('/api/tasks', { method: 'POST', headers, body }, env)
      expect(res.status).toBe(201)
      return taskBody.parse(await res.json()).task
    },
    patch: (id: string, fields: object) =>
      app.request(
        `/api/tasks/${id}`,
        { method: 'PATCH', headers, body: JSON.stringify(fields) },
        env,
      ),
    async read(id: string) {
      const res = await get(`/api/tasks/${id}`)
      expect(res.status).toBe(200)
      return taskBody.parse(await res.json()).task
    },
  }
}

describe('task write invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('PATCH moves a task to another board only with a stage of that board', async () => {
    const client = await taskClient()
    await client.addRoadmapBoard()
    const task = await client.create({})

    const rejected = await client.patch(task.id, { boardKey: 'roadmap' })
    expect(rejected.status).toBe(400)
    expect(await rejected.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(await client.read(task.id)).toEqual(task)

    const sameBoard = await client.patch(task.id, { boardKey: 'main', title: 'Renamed' })
    expect(sameBoard.status).toBe(200)
    expect(await client.read(task.id)).toMatchObject({
      title: 'Renamed',
      boardKey: 'main',
      stageId: task.stageId,
    })

    const moved = await client.patch(task.id, roadmapShipped)
    expect(moved.status).toBe(200)
    expect(await client.read(task.id)).toMatchObject({ ...roadmapShipped, done: true })
  })

  it.each([
    {
      sends: 'its old board with a title and an assignment change',
      stalePatch: () => ({ boardKey: 'main', title: 'Stale rename', assigneeIds: [] }),
    },
    {
      sends: 'a stage of its old board alone',
      stalePatch: (openStageId: string) => ({ stageId: openStageId }),
    },
  ])(
    'PATCH overtaken by a board move is rejected whole when it sends $sends',
    async ({ stalePatch }) => {
      const client = await taskClient()
      await client.addRoadmapBoard()
      const task = await client.create({ assigneeIds: ['user_staff'] })
      const res = await client.get('/api/tasks/stages?boardKey=main')
      const { stages } = stagesBody.parse(await res.json())
      // Open, so that writing it over the shipped task would also undo its completion.
      const open = stages.find((stage) => !stage.isTerminal && stage.id !== task.stageId)!

      // The move commits after the stale PATCH has read and validated, right before it writes.
      let committed: unknown
      const write = tasksRepo.updateTask
      vi.spyOn(tasksRepo, 'updateTask').mockImplementationOnce(async (...args) => {
        expect((await client.patch(task.id, roadmapShipped)).status).toBe(200)
        committed = await client.read(task.id)
        return write(...args)
      })
      const stale = await client.patch(task.id, stalePatch(open.id))

      expect(committed).toMatchObject({
        ...roadmapShipped,
        done: true,
        title: task.title,
        assigneeIds: ['user_staff'],
      })
      expect(await client.read(task.id)).toEqual(committed)
      expect(stale.status).toBe(400)
      expect(await stale.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    },
  )

  it('PATCH changes the scope pair as a whole or not at all', async () => {
    const client = await taskClient()
    const scope = { scopeKind: 'project', scopeId: 'project_1' }
    const task = await client.create(scope)

    for (const half of [{ scopeKind: null }, { scopeId: null }]) {
      const rejected = await client.patch(task.id, half)
      expect(rejected.status, JSON.stringify(half)).toBe(400)
      expect(await client.read(task.id), JSON.stringify(half)).toEqual(task)
    }

    expect((await client.patch(task.id, { title: 'Renamed' })).status).toBe(200)
    expect(await client.read(task.id)).toMatchObject(scope)

    const cleared = await client.patch(task.id, { scopeKind: null, scopeId: null })
    expect(cleared.status).toBe(200)
    expect(await client.read(task.id)).toMatchObject({ scopeKind: null, scopeId: null })
  })

  it('POST without done follows the stage, and an explicit done wins', async () => {
    const client = await taskClient()
    const res = await client.get('/api/tasks/stages?boardKey=main')
    expect(res.status).toBe(200)
    const { stages } = stagesBody.parse(await res.json())
    const terminal = stages.find((stage) => stage.isTerminal)!

    const cases = [
      { fields: { stageId: terminal.id }, done: true },
      { fields: { stageId: terminal.id, done: false }, done: false },
      { fields: {}, done: false },
      { fields: { done: true }, done: true },
    ]
    for (const { fields, done } of cases) {
      const task = await client.create(fields)
      expect((await client.read(task.id)).done, JSON.stringify(fields)).toBe(done)
    }
  })
})
