import { takeListPage } from '@kit/core'
import type { KitDb } from '../lib/db-type'
import * as journalRepo from '../repos/representation-journal'

export async function listPersonalRepresentationJournal(
  db: KitDb,
  subject: string,
  sessionId: string,
  limit: number,
  cursor?: { createdAt: number; id: string },
) {
  const result = await journalRepo.listRepresentationJournal(db, subject, sessionId, limit, cursor)
  if (result.blocked) return { blocked: true as const }
  const page = takeListPage(result.items, limit, (row) => ({
    createdAt: row.startedAt,
    id: String(row.rowid),
  }))
  return {
    blocked: false as const,
    items: page.items.map(({ actorName, startedAt }) => ({ actorName, startedAt })),
    nextCursor: page.nextCursor,
  }
}
