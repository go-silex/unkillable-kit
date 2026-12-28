import { D1_IN_ARRAY_CHUNK, mapInChunks } from '@kit/db'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { kitTaskAssignees, kitTaskLinks, kitTaskStages, kitTasks } from './drizzle-schema'
import { type LinkIssue, linkIssue } from './links'

type Db = DrizzleD1Database<Record<string, unknown>>

export async function listStages(db: Db, orgId: string, boardKey?: string) {
  if (boardKey) {
    return db
      .select()
      .from(kitTaskStages)
      .where(and(eq(kitTaskStages.orgId, orgId), eq(kitTaskStages.boardKey, boardKey)))
      .orderBy(asc(kitTaskStages.position))
      .all()
  }
  return db
    .select()
    .from(kitTaskStages)
    .where(eq(kitTaskStages.orgId, orgId))
    .orderBy(asc(kitTaskStages.position))
    .all()
}

export async function insertStage(db: Db, row: typeof kitTaskStages.$inferInsert) {
  await db.insert(kitTaskStages).values(row).run()
  return row
}

export async function listTasks(db: Db, orgId: string) {
  return db.select().from(kitTasks).where(eq(kitTasks.orgId, orgId)).all()
}

export async function getTask(db: Db, orgId: string, id: string) {
  const rows = await db
    .select()
    .from(kitTasks)
    .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, id)))
    .all()
  return rows[0] ?? null
}

export async function insertTask(
  db: Db,
  row: typeof kitTasks.$inferInsert,
  assigneeIds: string[] = [],
) {
  const assignees = [...new Set(assigneeIds)]
  await db.batch([
    db.insert(kitTasks).values(row),
    ...assigneeInserts(db, row.orgId, row.id, assignees, row.createdAt),
  ])
  return row
}

/** Fields a patch may never carry: identity and the tenant of record (ADR-0007 D2). */
const IMMUTABLE_TASK_FIELDS = ['id', 'orgId', 'createdBy', 'createdAt'] as const

/** Returns the stored board and stage, or null if the task or resulting pair did not match. */
export async function updateTask(
  db: Db,
  orgId: string,
  id: string,
  patch: Omit<Partial<typeof kitTasks.$inferInsert>, (typeof IMMUTABLE_TASK_FIELDS)[number]>,
) {
  // Type-level guard for typed callers; the throw covers untyped ones (the tenant must never move).
  for (const field of IMMUTABLE_TASK_FIELDS) {
    if (field in patch) throw new Error(`updateTask: ${field} is immutable`)
  }
  // A concurrent move can change the half omitted by a PATCH. Resolve it in the UPDATE.
  const validStage =
    patch.boardKey === undefined && patch.stageId === undefined
      ? undefined
      : sql`exists (
          select 1 from ${kitTaskStages}
          where ${kitTaskStages.orgId} = ${orgId}
            and ${kitTaskStages.id} = ${patch.stageId ?? kitTasks.stageId}
            and ${kitTaskStages.boardKey} = ${patch.boardKey ?? kitTasks.boardKey}
        )`
  const [stored] = await db
    .update(kitTasks)
    .set(patch)
    .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, id), validStage))
    .returning({ boardKey: kitTasks.boardKey, stageId: kitTasks.stageId })
  return stored ?? null
}

/** Deletes the task and its children in `orgId`. A task of another org is left untouched. */
export async function deleteTask(db: Db, orgId: string, id: string) {
  // Children first, only after the task is proven to belong to `orgId`.
  if (!(await getTask(db, orgId, id))) return
  await db.delete(kitTaskAssignees).where(eq(kitTaskAssignees.taskId, id)).run()
  await db
    .delete(kitTaskLinks)
    .where(
      and(
        eq(kitTaskLinks.orgId, orgId),
        // drizzle: delete where from or to — two deletes
        eq(kitTaskLinks.fromTaskId, id),
      ),
    )
    .run()
  await db
    .delete(kitTaskLinks)
    .where(and(eq(kitTaskLinks.orgId, orgId), eq(kitTaskLinks.toTaskId, id)))
    .run()
  await db
    .delete(kitTasks)
    .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, id)))
    .run()
}

/** Assignees of `taskIds` owned by `orgId`. */
export async function listAssigneesForTasks(db: Db, orgId: string, taskIds: string[]) {
  return mapInChunks(taskIds, D1_IN_ARRAY_CHUNK, (chunk) =>
    db
      .select({
        orgId: kitTasks.orgId,
        taskId: kitTaskAssignees.taskId,
        userId: kitTaskAssignees.userId,
        createdAt: kitTaskAssignees.createdAt,
      })
      .from(kitTaskAssignees)
      .innerJoin(kitTasks, eq(kitTasks.id, kitTaskAssignees.taskId))
      .where(and(eq(kitTasks.orgId, orgId), inArray(kitTaskAssignees.taskId, chunk)))
      .all(),
  )
}

/** Bound parameters per assignee row: org_id, task_id, user_id, created_at. */
const ASSIGNEE_COLUMNS = 4

function assigneeInserts(db: Db, orgId: string, taskId: string, userIds: string[], now: number) {
  const owned = sql`exists (select 1 from ${kitTasks} where ${kitTasks.orgId} = ${orgId} and ${kitTasks.id} = ${taskId})`
  const inserts = []
  const chunkSize = Math.floor((D1_IN_ARRAY_CHUNK - 2) / ASSIGNEE_COLUMNS)
  for (let i = 0; i < userIds.length; i += chunkSize) {
    const rows = userIds
      .slice(i, i + chunkSize)
      .map((userId) => sql`(${orgId}, ${taskId}, ${userId}, ${now})`)
    inserts.push(
      db.insert(kitTaskAssignees).select(sql`
        select column1, column2, column3, column4
        from (values ${sql.join(rows, sql`, `)})
        where ${owned}
      `),
    )
  }
  return inserts
}

/**
 * Replaces the assignees of a task owned by `orgId` atomically and returns its membership delta.
 * Returns null, writing nothing, when the task is not owned. Membership is the caller's check.
 */
export async function replaceAssignees(
  db: Db,
  orgId: string,
  taskId: string,
  userIds: string[],
  now: number,
): Promise<{ added: string[]; removed: string[] } | null> {
  const distinct = [...new Set(userIds)]
  const ownedTask = db
    .select({ id: kitTasks.id })
    .from(kitTasks)
    .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, taskId)))
  const previousAssignees = db
    .select({ userId: kitTaskAssignees.userId })
    .from(kitTaskAssignees)
    .innerJoin(kitTasks, eq(kitTasks.id, kitTaskAssignees.taskId))
    .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, taskId)))
  const owned = sql`exists (select 1 from ${kitTasks} where ${kitTasks.orgId} = ${orgId} and ${kitTasks.id} = ${taskId})`
  const remove = db.delete(kitTaskAssignees).where(and(eq(kitTaskAssignees.taskId, taskId), owned))
  const [tasks, previous] = await db.batch([
    ownedTask,
    previousAssignees,
    remove,
    ...assigneeInserts(db, orgId, taskId, distinct, now),
  ])
  if (tasks.length === 0) return null
  const before = new Set(previous.map((row) => row.userId))
  const after = new Set(distinct)
  return {
    added: distinct.filter((userId) => !before.has(userId)),
    removed: [...before].filter((userId) => !after.has(userId)),
  }
}

export async function listLinks(db: Db, orgId: string) {
  return db.select().from(kitTaskLinks).where(eq(kitTaskLinks.orgId, orgId)).all()
}

type TaskLinkRow = typeof kitTaskLinks.$inferInsert

export class TaskLinkWriteError extends Error {
  /** Null means an endpoint is missing from the owning Organization. */
  constructor(readonly issues: LinkIssue[] | null) {
    super(
      issues === null ? 'insertLink: both tasks must belong to the link org' : issues[0]?.message,
    )
    this.name = 'TaskLinkWriteError'
  }
}

/** Inserts a link only when both endpoints are owned and the resulting link respects ADR-0007 D2. */
export async function insertLink(db: Db, row: TaskLinkRow) {
  const { id, orgId, fromTaskId, toTaskId, kind, createdAt } = row
  const reflexive = fromTaskId === toTaskId
  const owned = sql<number>`(
    select count(*) = ${reflexive ? 1 : 2} from ${kitTasks}
    where ${kitTasks.orgId} = ${orgId} and ${kitTasks.id} in (${fromTaskId}, ${toTaskId})
  )`
  const sameGraph = sql`${kitTaskLinks.orgId} = ${orgId} and ${kitTaskLinks.kind} = ${kind}`
  const duplicate = sql<number>`exists (
    select 1 from ${kitTaskLinks}
    where ${sameGraph} and ${kitTaskLinks.fromTaskId} = ${fromTaskId} and ${kitTaskLinks.toTaskId} = ${toTaskId}
  )`
  const parent =
    kind === 'parent'
      ? sql<number>`exists (
          select 1 from ${kitTaskLinks} where ${sameGraph} and ${kitTaskLinks.toTaskId} = ${toTaskId}
        )`
      : sql<number>`0`
  // UNION visits each reachable task once, even if an old graph already contains a cycle.
  const cycle = sql<number>`exists (
    with recursive reachable(task_id) as (
      select ${toTaskId}
      union
      select ${kitTaskLinks.toTaskId} from ${kitTaskLinks}
      join reachable on ${kitTaskLinks.fromTaskId} = reachable.task_id
      where ${sameGraph}
    )
    select 1 from reachable where task_id = ${fromTaskId}
  )`
  // Only the INSERT decides whether to persist. On rejection the batch reads the
  // reasons in the same transaction, so a concurrent delete cannot change the diagnosis.
  const [, [rejection]] = await db.batch([
    db.insert(kitTaskLinks).select(sql`
      select ${id}, ${orgId}, ${fromTaskId}, ${toTaskId}, ${kind}, ${createdAt}
      where ${owned} and ${reflexive ? 0 : 1} and not ${duplicate} and not ${parent} and not ${cycle}
    `),
    // Explicit aliases keep Drizzle's batch row mapping positional (e.g. `0` is an integer key).
    db
      .select({
        owned: owned.as('owned'),
        duplicate: duplicate.as('duplicate'),
        parent: parent.as('parent'),
        cycle: cycle.as('cycle'),
      })
      .from(sql`(select 1)`)
      .where(sql`changes() = 0`),
  ])
  if (!rejection) return row
  if (!rejection.owned) throw new TaskLinkWriteError(null)
  if (reflexive) throw new TaskLinkWriteError([linkIssue('REFLEXIVE', kind)])
  const issues: LinkIssue[] = []
  if (rejection.duplicate) issues.push(linkIssue('DUPLICATE_EDGE', kind))
  if (rejection.parent) issues.push(linkIssue('MULTIPLE_PARENTS', kind))
  if (rejection.cycle) issues.push(linkIssue('CYCLE', kind))
  throw new TaskLinkWriteError(issues)
}

export async function deleteLink(db: Db, orgId: string, id: string) {
  await db
    .delete(kitTaskLinks)
    .where(and(eq(kitTaskLinks.orgId, orgId), eq(kitTaskLinks.id, id)))
    .run()
}
