import { clampListLimit, decodeListCursor, takeListPage } from '@kit/core'
import type { KitD1Database } from '@kit/db'
import type { ListPage } from '@kit/types'
import * as z from 'zod'
import { InstructionsError } from '../errors'
import type { InstructionRefusal, InstructionScope, InstructionTrial } from '../types'
import type { InstructionPageRequest } from './history'
import { identitySchema, parseInput, parseScope, resultRows, unexpectedRows } from './rows'
import { trialFromRow } from './trial-rows'

export type ReadInstructionTrialInput = {
  readonly scope: InstructionScope
  readonly trialId: string
}

export type ReadInstructionTrialResult =
  { readonly ok: true; readonly trial: InstructionTrial } | InstructionRefusal<'trial-not-found'>

export type ListInstructionTrialsInput = {
  readonly scope: InstructionScope
  /** Only the trials of this revision; another scope's revision lists nothing. */
  readonly revisionId?: string
  readonly page?: InstructionPageRequest
}

export type ListInstructionTrialsResult = {
  readonly ok: true
  /** Newest reservation first. */
  readonly page: ListPage<InstructionTrial>
}

const READ_SQL = `SELECT id, revision_id, actor_id, day, reserved_at, profile, max_attempts,
  output_tokens, total_tokens, outcome, failure, attempts, tokens, finished_at
FROM kit_instruction_trials
WHERE id = ? AND org_id = ? AND automation_key = ?`

/** Optional revision filter and keyset bound: a `NULL` bind disables each. */
const LIST_SQL = `SELECT id, revision_id, actor_id, day, reserved_at, profile, max_attempts,
  output_tokens, total_tokens, outcome, failure, attempts, tokens, finished_at
FROM kit_instruction_trials
WHERE org_id = ? AND automation_key = ?
  AND (? IS NULL OR revision_id = ?)
  AND (? IS NULL OR reserved_at < ? OR (reserved_at = ? AND id < ?))
ORDER BY reserved_at DESC, id DESC
LIMIT ?`

const listInputSchema = z.object({
  revisionId: identitySchema.optional(),
  page: z
    .object({ limit: z.number().optional(), cursor: z.string().nullable().optional() })
    .optional(),
})
const cursorSchema = z.strictObject({ reservedAt: z.number().int(), id: identitySchema })

function pageBound(cursor: string | null | undefined): z.infer<typeof cursorSchema> | null {
  if (cursor == null) return null
  let keyset: unknown
  try {
    keyset = decodeListCursor(cursor)
  } catch {
    throw new InstructionsError('INPUT_INVALID')
  }
  return parseInput(cursorSchema, keyset)
}

/**
 * The scope's trial with that id, finished or not; another scope's reads as absent. After
 * `TRIAL_UNCONFIRMED`, this read is the trial's only outcome (ADR-0032 D5).
 */
export async function readInstructionTrial(
  db: KitD1Database,
  input: ReadInstructionTrialInput,
): Promise<ReadInstructionTrialResult> {
  const scope = parseScope(input?.scope)
  const trialId = parseInput(identitySchema, input.trialId)
  const row = await db
    .prepare(READ_SQL)
    .bind(trialId, scope.organizationId, scope.automationKey)
    .first()
  if (row === null) return { ok: false, reason: 'trial-not-found' }
  return { ok: true, trial: trialFromRow(row) }
}

/** One page of the scope's trials, optionally of one revision, newest reservation first. */
export async function listInstructionTrials(
  db: KitD1Database,
  input: ListInstructionTrialsInput,
): Promise<ListInstructionTrialsResult> {
  const { organizationId: org, automationKey: key } = parseScope(input?.scope)
  const { revisionId = null, page } = parseInput(listInputSchema, input)
  const limit = clampListLimit(page?.limit)
  const after = pageBound(page?.cursor)
  const at = after?.reservedAt ?? null
  const rows = resultRows(
    await db
      .prepare(LIST_SQL)
      .bind(org, key, revisionId, revisionId, at, at, at, after?.id ?? null, limit + 1)
      .all(),
  )
  if (!rows) unexpectedRows()
  return {
    ok: true,
    page: takeListPage(rows.map(trialFromRow), limit, (trial) => ({
      reservedAt: trial.reservedAt,
      id: trial.id,
    })),
  }
}
