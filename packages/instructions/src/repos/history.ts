import { clampListLimit, takeListPage } from '@kit/core'
import type { KitD1Database } from '@kit/db'
import type { ListPage } from '@kit/types'
import * as z from 'zod'
import type {
  InstructionRefusal,
  InstructionRevision,
  InstructionRevisionSummary,
  InstructionScope,
} from '../types'
import {
  identitySchema,
  pageSchema,
  parseCursor,
  parseInput,
  parseScope,
  resultRows,
  revisionFromRow,
  summaryFromRow,
  unexpectedRows,
} from './rows'

/** An ADR-0010 page request: `limit` is clamped to 1–100 (default 50); `cursor` is opaque. */
export type InstructionPageRequest = {
  readonly limit?: number
  readonly cursor?: string | null
}

export type ListInstructionRevisionsInput = {
  readonly scope: InstructionScope
  readonly page?: InstructionPageRequest
}

export type ListInstructionRevisionsResult = {
  readonly ok: true
  /** The revision with the highest sequence, at the same read as the page; `null` when empty. */
  readonly headId: string | null
  /** Newest first; no content. */
  readonly page: ListPage<InstructionRevisionSummary>
}

export type ReadInstructionRevisionInput = {
  readonly scope: InstructionScope
  readonly revisionId: string
}

export type ReadInstructionRevisionResult =
  | { readonly ok: true; readonly revision: InstructionRevision }
  | InstructionRefusal<'revision-not-found'>

/** Above any stored sequence: the first page starts at the head. */
const FIRST_PAGE = Number.MAX_SAFE_INTEGER

const listInputSchema = z.object({
  page: pageSchema,
})
const cursorSchema = z.strictObject({ sequence: z.number().int().positive() })
/** Every listed row carries the head; a page row's `id` is `null` when the page is empty. */
const listRowSchema = z.looseObject({ head_id: z.string().nullable(), id: z.string().nullable() })

const LIST_SQL = `SELECT head.id AS head_id, page.*
FROM (
  SELECT (
    SELECT id FROM kit_instruction_revisions
    WHERE org_id = ? AND automation_key = ?
    ORDER BY sequence DESC LIMIT 1
  ) AS id
) AS head
LEFT JOIN (
  SELECT id, sequence, parent_id, origin, default_version, actor_id, created_at
  FROM kit_instruction_revisions
  WHERE org_id = ? AND automation_key = ? AND sequence < ?
  ORDER BY sequence DESC LIMIT ?
) AS page
ORDER BY page.sequence DESC`

const READ_SQL = `SELECT id, sequence, parent_id, origin, default_version, actor_id, created_at, content
FROM kit_instruction_revisions
WHERE id = ? AND org_id = ? AND automation_key = ?`

/** One page of the scope's revisions, newest first, and the head id, from one read. */
export async function listInstructionRevisions(
  db: KitD1Database,
  input: ListInstructionRevisionsInput,
): Promise<ListInstructionRevisionsResult> {
  const { organizationId: org, automationKey: key } = parseScope(input?.scope)
  const { page } = parseInput(listInputSchema, input)
  const limit = clampListLimit(page?.limit)
  const before = parseCursor(cursorSchema, page?.cursor)?.sequence ?? FIRST_PAGE
  const rows = resultRows(
    await db
      .prepare(LIST_SQL)
      .bind(org, key, org, key, before, limit + 1)
      .all(),
  )
  if (!rows || rows.length === 0) unexpectedRows()
  let headId: string | null = null
  const items: InstructionRevisionSummary[] = []
  rows.forEach((row, index) => {
    const listed = listRowSchema.safeParse(row)
    if (!listed.success) unexpectedRows()
    if (index === 0) headId = listed.data.head_id
    if (listed.data.id !== null) items.push(summaryFromRow(row) ?? unexpectedRows())
  })
  return {
    ok: true,
    headId,
    page: takeListPage(items, limit, (item) => ({ sequence: item.sequence })),
  }
}

/** The scope's revision with that id and its content; another scope's reads as absent. */
export async function readInstructionRevision(
  db: KitD1Database,
  input: ReadInstructionRevisionInput,
): Promise<ReadInstructionRevisionResult> {
  const scope = parseScope(input?.scope)
  const revisionId = parseInput(identitySchema, input.revisionId)
  const row = await db
    .prepare(READ_SQL)
    .bind(revisionId, scope.organizationId, scope.automationKey)
    .first()
  if (row === null) return { ok: false, reason: 'revision-not-found' }
  return { ok: true, revision: revisionFromRow(row) }
}
