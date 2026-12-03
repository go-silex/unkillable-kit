import { AppError, parseOrThrow } from '@kit/core'
import type { Audience } from '@kit/tasks'
import { canViewTask, createTaskLinkInputSchema } from '@kit/tasks'
import { insertLink, listLinks, listTasks, TaskLinkWriteError } from '@kit/tasks/repos'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { schema } from '../db/schema'
import { recordTaskLinkMutation } from './task-audit'

type Db = DrizzleD1Database<typeof schema>

export async function createLinkForOrg(
  db: Db,
  orgId: string,
  actorId: string,
  audience: Audience,
  raw: unknown,
) {
  if (audience === 'external') throw AppError.forbidden()
  const input = parseOrThrow(
    createTaskLinkInputSchema,
    { ...(raw as object), orgId },
    'Invalid task link',
  )
  const id = crypto.randomUUID()
  const { fromTaskId, toTaskId, kind } = input
  try {
    await insertLink(db, { id, orgId, fromTaskId, toTaskId, kind, createdAt: Date.now() })
  } catch (error) {
    if (!(error instanceof TaskLinkWriteError)) throw error
    if (error.issues === null) throw AppError.notFound('Task not found')
    throw AppError.validation(error.message, { issues: error.issues })
  }
  await recordTaskLinkMutation(db, {
    kind: 'link_create',
    orgId,
    taskId: id,
    actorId,
    meta: { linkKind: kind },
  })
  return { id, orgId, fromTaskId, toTaskId, kind }
}

export async function listLinksForOrg(db: Db, orgId: string, audience: Audience) {
  const [links, tasks] = await Promise.all([listLinks(db, orgId), listTasks(db, orgId)])
  const byId = new Map(
    tasks.map((task) => [task.id, { visibility: task.visibility as 'internal' | 'shared' }]),
  )
  return links.filter((link) => {
    const from = byId.get(link.fromTaskId)
    const to = byId.get(link.toTaskId)
    return from != null && to != null && canViewTask(from, audience) && canViewTask(to, audience)
  })
}
