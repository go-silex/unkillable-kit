import { kitComments } from '@kit/comments/schema'
import { AppError } from '@kit/core'
import type { Audience } from '@kit/tasks'
import { kitTasks } from '@kit/tasks/schema'
import { and, DrizzleQueryError, eq, sql } from 'drizzle-orm'
import type { KitDb } from '../lib/db-type'

type TaskComment = Omit<typeof kitComments.$inferSelect, 'targetType'>

export async function insertTaskComment(db: KitDb, row: TaskComment, audience: Audience) {
  // Read the target's ownership and visibility at insertion, not in a separate request to D1.
  return db
    .insert(kitComments)
    .select(
      db
        .select({
          id: sql<string>`${row.id}`.as('id'),
          orgId: kitTasks.orgId,
          targetType: sql<string>`'task'`.as('target_type'),
          targetId: kitTasks.id,
          authorId: sql<string>`${row.authorId}`.as('author_id'),
          body: sql<string>`${row.body}`.as('body'),
          visibility: sql<string>`${row.visibility}`.as('visibility'),
          createdAt: sql<number>`${row.createdAt}`.as('created_at'),
          updatedAt: sql<number>`${row.updatedAt}`.as('updated_at'),
        })
        .from(kitTasks)
        .where(
          and(
            eq(kitTasks.orgId, row.orgId),
            eq(kitTasks.id, row.targetId),
            audience === 'staff' ? undefined : eq(kitTasks.visibility, 'shared'),
          ),
        ),
    )
    .returning()
    .get()
    .catch((err: unknown) => {
      if (!(err instanceof DrizzleQueryError)) throw err
      // Drizzle's message and stack include bound values, including the comment body.
      throw AppError.internal('Task comment insert failed')
    })
}

export async function deleteTaskWithComments(db: KitDb, orgId: string, taskId: string) {
  // Assignees and links cascade. Only clean up comments if this batch deleted the parent.
  const [deleted] = await db.batch([
    db
      .delete(kitTasks)
      .where(and(eq(kitTasks.orgId, orgId), eq(kitTasks.id, taskId)))
      .returning({ id: kitTasks.id }),
    db
      .delete(kitComments)
      .where(
        and(
          eq(kitComments.orgId, orgId),
          eq(kitComments.targetType, 'task'),
          eq(kitComments.targetId, taskId),
          sql`changes() = 1`,
        ),
      ),
  ])
  return deleted.length === 1
}
