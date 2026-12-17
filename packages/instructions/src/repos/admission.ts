import { executeD1Batch, type KitD1Database, type KitD1Statement } from '@kit/db'
import * as z from 'zod'
import { declaredAutomation, type InstructionAutomations } from '../definitions'
import { InstructionsError } from '../errors'
import type { InstructionPin, InstructionRefusal, InstructionScope } from '../types'
import { parseInput, parseScope, resultRows, unexpectedRows } from './rows'

export type AdmitInstructionPinInput = {
  readonly scope: InstructionScope
  /**
   * The caller's stable identity for one durable admission, reused by every retry of it: 1 to 128
   * printable ASCII characters, unique in the scope.
   */
  readonly admissionKey: string
  /** The set built once by `defineInstructionAutomations`; its default is recorded and may be pinned. */
  readonly definitions: InstructionAutomations
}

export type AdmitInstructionPinPlan = {
  readonly ok: true
  /**
   * Bound, not executed: the default row, the conditional pin, then the read of the key's pin.
   * The default row binds the default content: execute the statements, never log them.
   */
  readonly statements: readonly KitD1Statement[]
}

export type AdmitInstructionPinOutcome = {
  readonly ok: true
  readonly pin: InstructionPin
  /** True only when this batch inserted the pin; false when the key already had one. */
  readonly created: boolean
}

export type AdmitInstructionPinResult =
  AdmitInstructionPinOutcome | InstructionRefusal<'default-version-conflict'>

export type ResolveInstructionPinInput = {
  readonly scope: InstructionScope
  readonly admissionKey: string
}

export type ResolveInstructionPinResult =
  | { readonly ok: true; readonly pin: InstructionPin; readonly content: string }
  | InstructionRefusal<'pin-not-found'>

/** Printable ASCII, U+0020 to U+007E. */
const ADMISSION_KEY = /^[\x20-\x7e]{1,128}$/
const admissionKeySchema = z.string().regex(ADMISSION_KEY)

/** At planning: the scope already holds the current default version with other content. */
const CONFLICT_SQL = `SELECT 1 AS conflict FROM kit_instruction_defaults
WHERE org_id = ? AND automation_key = ? AND version = ? AND content <> ?`

/**
 * Records the default version unless the same row is there. A row of that version with other
 * content, recorded after planning, makes this insert fail its primary key and abort the batch.
 */
const DEFAULT_SQL = `INSERT INTO kit_instruction_defaults (org_id, automation_key, version, content, recorded_at)
SELECT ?, ?, ?, ?, ?
WHERE NOT EXISTS (
  SELECT 1 FROM kit_instruction_defaults
  WHERE org_id = ? AND automation_key = ? AND version = ? AND content = ?
)`

/** Pins the Active revision at commit, else the default version, only when the key has no pin. */
const PIN_SQL = `INSERT INTO kit_instruction_pins
  (org_id, automation_key, admission_key, source, revision_id, default_version, created_at)
SELECT ?, ?, ?,
  CASE WHEN selection.revision_id IS NULL THEN 'default' ELSE 'revision' END,
  selection.revision_id,
  CASE WHEN selection.revision_id IS NULL THEN ? END,
  ?
FROM (SELECT 1) AS anchor
LEFT JOIN (
  SELECT revision_id FROM kit_instruction_selections WHERE org_id = ? AND automation_key = ?
) AS selection
WHERE NOT EXISTS (
  SELECT 1 FROM kit_instruction_pins WHERE org_id = ? AND automation_key = ? AND admission_key = ?
)
RETURNING source, revision_id, default_version`

const PIN_READ_SQL = `SELECT source, revision_id, default_version FROM kit_instruction_pins
WHERE org_id = ? AND automation_key = ? AND admission_key = ?`

/** The pin and the one row it names; never the selection, the head or a definition. */
const RESOLVE_SQL = `SELECT pin.source, pin.revision_id, pin.default_version,
  CASE pin.source WHEN 'revision' THEN revision.content ELSE recorded.content END AS content
FROM kit_instruction_pins AS pin
LEFT JOIN kit_instruction_revisions AS revision
  ON revision.org_id = pin.org_id AND revision.automation_key = pin.automation_key
  AND revision.id = pin.revision_id
LEFT JOIN kit_instruction_defaults AS recorded
  ON recorded.org_id = pin.org_id AND recorded.automation_key = pin.automation_key
  AND recorded.version = pin.default_version
WHERE pin.org_id = ? AND pin.automation_key = ? AND pin.admission_key = ?`

const pinRowSchema = z
  .discriminatedUnion('source', [
    z.object({ source: z.literal('revision'), revision_id: z.string(), default_version: z.null() }),
    z.object({ source: z.literal('default'), revision_id: z.null(), default_version: z.string() }),
  ])
  .transform(
    (row): InstructionPin =>
      row.source === 'revision'
        ? { source: 'revision', revisionId: row.revision_id }
        : { source: 'default', defaultVersion: row.default_version },
  )
const contentRowSchema = z.object({ content: z.string() })

function pinFromRow(row: unknown): InstructionPin | null {
  const parsed = pinRowSchema.safeParse(row)
  return parsed.success ? parsed.data : null
}

/**
 * Plans the admission pin for the App's own D1 batch, without executing it (ADR-0032 D7). It reads
 * only the scope's row for the current default version: other content under it refuses with
 * `default-version-conflict` and no statement.
 */
export async function planAdmitInstructionPin(
  db: KitD1Database,
  input: AdmitInstructionPinInput,
): Promise<AdmitInstructionPinPlan | InstructionRefusal<'default-version-conflict'>> {
  const { organizationId: org, automationKey: key } = parseScope(input?.scope)
  const admissionKey = parseInput(admissionKeySchema, input.admissionKey)
  const { version, content } = declaredAutomation(input.definitions, key).default
  const conflict = await db.prepare(CONFLICT_SQL).bind(org, key, version, content).first()
  if (conflict !== null) return { ok: false, reason: 'default-version-conflict' }
  const now = Date.now()
  return Object.freeze({
    ok: true,
    statements: Object.freeze([
      db.prepare(DEFAULT_SQL).bind(org, key, version, content, now, org, key, version, content),
      db
        .prepare(PIN_SQL)
        .bind(org, key, admissionKey, version, now, org, key, org, key, admissionKey),
      db.prepare(PIN_READ_SQL).bind(org, key, admissionKey),
    ]),
  })
}

/**
 * Reads the results of exactly the planned statements, in order. A slice whose length or rows do
 * not fit the plan throws `INPUT_INVALID`; the caller owns the offset.
 */
export function interpretAdmitInstructionPinResults(
  plan: AdmitInstructionPinPlan,
  results: readonly unknown[],
): AdmitInstructionPinOutcome {
  if (!Array.isArray(results) || results.length !== plan.statements.length)
    throw new InstructionsError('INPUT_INVALID')
  const [recorded, inserted, read] = results.map(resultRows)
  if (recorded?.length !== 0 || !inserted || inserted.length > 1 || read?.length !== 1)
    throw new InstructionsError('INPUT_INVALID')
  const pin = pinFromRow(read[0])
  const created = inserted.length === 1
  if (!pin || (created && JSON.stringify(pinFromRow(inserted[0])) !== JSON.stringify(pin)))
    throw new InstructionsError('INPUT_INVALID')
  return { ok: true, pin, created }
}

/**
 * Pins the scope's Active revision, or the current Product default while none is active, under
 * `admissionKey` (ADR-0032 D7): the planned admission executed as a batch of its own. A key that
 * has a pin keeps it and returns it.
 */
export async function admitInstructionPin(
  db: KitD1Database,
  input: AdmitInstructionPinInput,
): Promise<AdmitInstructionPinResult> {
  const plan = await planAdmitInstructionPin(db, input)
  if (!plan.ok) return plan
  return interpretAdmitInstructionPinResults(plan, await executeD1Batch(db, [...plan.statements]))
}

/**
 * The content pinned under `admissionKey`, from the pin and the one row it names. It never reads
 * the selection, the head, the definitions or the current default, and never substitutes another
 * source: a missing pin returns `pin-not-found`.
 */
export async function resolveInstructionPin(
  db: KitD1Database,
  input: ResolveInstructionPinInput,
): Promise<ResolveInstructionPinResult> {
  const { organizationId: org, automationKey: key } = parseScope(input?.scope)
  const admissionKey = parseInput(admissionKeySchema, input.admissionKey)
  const row = await db.prepare(RESOLVE_SQL).bind(org, key, admissionKey).first()
  if (row === null) return { ok: false, reason: 'pin-not-found' }
  const pin = pinFromRow(row)
  const content = contentRowSchema.safeParse(row)
  if (!(pin && content.success)) unexpectedRows()
  return { ok: true, pin, content: content.data.content }
}
