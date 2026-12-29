import { executeD1Batch, type KitD1Database, type KitD1Statement } from '@kit/db'
import * as z from 'zod'
import { isInstructionContent } from '../content'
import { declaredAutomation, type InstructionAutomations } from '../definitions'
import { InstructionsError } from '../errors'
import {
  INSTRUCTION_DEFAULT_COPY_ORIGIN,
  INSTRUCTION_EDIT_ORIGIN,
  type InstructionRefusal,
  type InstructionRevisionSummary,
  type InstructionScope,
} from '../types'
import { identitySchema, parseInput, parseScope, resultRows, summaryFromRow } from './rows'

export type AppendInstructionRevisionInput = {
  readonly scope: InstructionScope
  /** The head the caller saw, or `null` for an empty history. */
  readonly expectedHeadId: string | null
  /** New content, or a copy of the definition's current Product default (no content passed). */
  readonly revision:
    | { readonly origin: typeof INSTRUCTION_EDIT_ORIGIN; readonly content: string }
    | { readonly origin: typeof INSTRUCTION_DEFAULT_COPY_ORIGIN }
  /** From the App's authenticated principal. */
  readonly actorId: string
  /** The set built once by `defineInstructionAutomations`. */
  readonly definitions: InstructionAutomations
  /**
   * Optional assertion from `prepareD1BatchAssertion` on the same binding, built by server code.
   * It runs first in the batch; when it aborts, the batch rolls back and nothing is appended.
   */
  readonly precondition?: KitD1Statement
}

/** SQL predicate that is true, in the statement right after the plan, only after an append. */
const APPENDED_WHEN = 'changes() = 1'

export type AppendInstructionRevisionPlan = {
  readonly ok: true
  /** Minted at planning; the revision's id once the batch commits with an append. */
  readonly revisionId: string
  /**
   * Bound, not executed: the precondition when given, then the conditional append, last. The
   * append binds the content: execute the statements, never log or serialize them.
   */
  readonly statements: readonly KitD1Statement[]
  /** Put `WHERE <appendedWhen>` on the App write placed immediately after `statements`. */
  readonly appendedWhen: typeof APPENDED_WHEN
}

export type AppendInstructionRevisionOutcome =
  | { readonly ok: true; readonly revision: InstructionRevisionSummary }
  | InstructionRefusal<'head-conflict'>

export type AppendInstructionRevisionResult =
  AppendInstructionRevisionOutcome | InstructionRefusal<'content-invalid'>

const statementSchema = z.custom<KitD1Statement>(
  (value) => typeof value === 'object' && value !== null,
)
const inputSchema = z.object({
  expectedHeadId: identitySchema.nullable(),
  revision: z.discriminatedUnion('origin', [
    z.strictObject({ origin: z.literal(INSTRUCTION_EDIT_ORIGIN), content: z.unknown() }),
    z.strictObject({ origin: z.literal(INSTRUCTION_DEFAULT_COPY_ORIGIN) }),
  ]),
  actorId: identitySchema,
  precondition: statementSchema.optional(),
})

/**
 * One statement: inserts the revision only while `expectedHeadId` is the head (`IS` matches
 * `NULL` for an empty history), with the next sequence and the head as parent.
 */
const APPEND_SQL = `INSERT INTO kit_instruction_revisions
  (id, org_id, automation_key, sequence, parent_id, content, origin, default_version, actor_id, created_at)
SELECT ?, ?, ?, coalesce(head.sequence, 0) + 1, head.id, ?, ?, ?, ?, ?
FROM (SELECT 1) AS anchor
LEFT JOIN (
  SELECT id, sequence FROM kit_instruction_revisions
  WHERE org_id = ? AND automation_key = ?
  ORDER BY sequence DESC LIMIT 1
) AS head
WHERE head.id IS ?
RETURNING id, sequence, parent_id, origin, default_version, actor_id, created_at`

/** Plans the conditional append for the App's own D1 batch, without executing it. */
export function planAppendInstructionRevision(
  db: KitD1Database,
  input: AppendInstructionRevisionInput,
): AppendInstructionRevisionPlan | InstructionRefusal<'content-invalid'> {
  const { organizationId: org, automationKey: key } = parseScope(input?.scope)
  const { expectedHeadId, revision, actorId, precondition } = parseInput(inputSchema, input)
  const automation = declaredAutomation(input.definitions, key)
  let content: string
  let defaultVersion: string | null = null
  if (revision.origin === INSTRUCTION_EDIT_ORIGIN) {
    if (!isInstructionContent(revision.content)) return { ok: false, reason: 'content-invalid' }
    content = revision.content
  } else {
    content = automation.default.content
    defaultVersion = automation.default.version
  }
  const revisionId = crypto.randomUUID()
  const append = db
    .prepare(APPEND_SQL)
    .bind(
      revisionId,
      org,
      key,
      content,
      revision.origin,
      defaultVersion,
      actorId,
      Date.now(),
      org,
      key,
      expectedHeadId,
    )
  return Object.freeze({
    ok: true,
    revisionId,
    statements: Object.freeze(precondition ? [precondition, append] : [append]),
    appendedWhen: APPENDED_WHEN,
  })
}

/**
 * Reads the results of exactly the planned statements, in order. A slice whose length or rows do
 * not fit the plan throws; the caller owns the offset.
 */
export function interpretAppendInstructionRevisionResults(
  plan: AppendInstructionRevisionPlan,
  results: readonly unknown[],
): AppendInstructionRevisionOutcome {
  if (!Array.isArray(results) || results.length !== plan.statements.length)
    throw new InstructionsError('INPUT_INVALID')
  const slots = results.map(resultRows)
  const rows = slots[slots.length - 1]
  if (slots.some((slot) => slot === null) || !rows || rows.length > 1)
    throw new InstructionsError('INPUT_INVALID')
  if (rows.length === 0) return { ok: false, reason: 'head-conflict' }
  const revision = summaryFromRow(rows[0])
  if (!revision || revision.id !== plan.revisionId) throw new InstructionsError('INPUT_INVALID')
  return { ok: true, revision }
}

/** The planned append executed as a batch of its own: same statements, same refusals. */
export async function appendInstructionRevision(
  db: KitD1Database,
  input: AppendInstructionRevisionInput,
): Promise<AppendInstructionRevisionResult> {
  const plan = planAppendInstructionRevision(db, input)
  if (!plan.ok) return plan
  return interpretAppendInstructionRevisionResults(
    plan,
    await executeD1Batch(db, [...plan.statements]),
  )
}
