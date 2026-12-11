import { sql } from 'drizzle-orm'
import type { KitDb } from '../lib/db-type'

/** Gate and read in one snapshot: no attached delegation may select journal rows. */
export async function listRepresentationJournal(
  db: KitDb,
  subject: string,
  sessionId: string,
  limit: number,
  cursor?: { createdAt: number; id: string },
) {
  const boundary = cursor
    ? sql`and (journal.started_at < ${cursor.createdAt}
        or (journal.started_at = ${cursor.createdAt} and journal.rowid < ${Number(cursor.id)}))`
    : sql``
  const rows = await db.all<{
    blocked: number
    actorName: string | null
    startedAt: number | null
    rowid: number | null
  }>(sql`
    with gate as (
      select (exists (select 1 from organization_representation_sessions
        where session_id = ${sessionId})
        or exists (select 1 from impersonation_sessions
        where session_id = ${sessionId})) as blocked
    )
    select gate.blocked, journal.actor_name as actorName,
      journal.started_at as startedAt, journal.rowid as rowid
    from gate left join organization_representation_journal as journal
      on gate.blocked = 0 and journal.subject_user_id = ${subject} ${boundary}
    order by journal.started_at desc, journal.rowid desc
    limit ${limit + 1}
  `)
  return {
    blocked: rows[0]?.blocked === 1,
    items: rows.flatMap((row) =>
      row.rowid === null
        ? []
        : [
            {
              actorName: row.actorName!,
              startedAt: row.startedAt!,
              rowid: row.rowid,
            },
          ],
    ),
  }
}
