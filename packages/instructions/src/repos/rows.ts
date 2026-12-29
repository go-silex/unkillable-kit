import { decodeListCursor } from '@kit/core'
import * as z from 'zod'
import { isAutomationKey } from '../definitions'
import { InstructionsError } from '../errors'
import {
  INSTRUCTION_DEFAULT_COPY_ORIGIN,
  INSTRUCTION_EDIT_ORIGIN,
  type InstructionRevision,
  type InstructionRevisionSummary,
  type InstructionScope,
} from '../types'

/** An Organization, actor or revision id from server code: 1 to 256 characters, no NUL. */
export const identitySchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes('\u0000'))

const scopeSchema = z.object({
  organizationId: identitySchema,
  automationKey: z.string().refine(isAutomationKey),
})

/** Parses server input with `schema`; anything else throws `INPUT_INVALID` without detail. */
export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new InstructionsError('INPUT_INVALID')
  return parsed.data
}

/** ADR-0010 page field: optional limit and opaque cursor. */
export const pageSchema = z
  .object({ limit: z.number().optional(), cursor: z.string().nullable().optional() })
  .optional()

/** A missing cursor is null. A malformed cursor or keyset is `INPUT_INVALID`. */
export function parseCursor<T>(schema: z.ZodType<T>, cursor: string | null | undefined): T | null {
  if (cursor == null) return null
  let keyset: unknown
  try {
    keyset = decodeListCursor(cursor)
  } catch {
    throw new InstructionsError('INPUT_INVALID')
  }
  return parseInput(schema, keyset)
}

export function parseScope(scope: unknown): InstructionScope {
  return parseInput(scopeSchema, scope)
}

const summaryBase = {
  id: z.string(),
  sequence: z.number().int().positive(),
  parent_id: z.string().nullable(),
  actor_id: z.string(),
  created_at: z.number().int(),
}
const summaryRowSchema = z
  .discriminatedUnion('origin', [
    z.object({
      ...summaryBase,
      origin: z.literal(INSTRUCTION_EDIT_ORIGIN),
      default_version: z.null(),
    }),
    z.object({
      ...summaryBase,
      origin: z.literal(INSTRUCTION_DEFAULT_COPY_ORIGIN),
      default_version: z.string(),
    }),
  ])
  .transform(
    (row): InstructionRevisionSummary => ({
      id: row.id,
      sequence: row.sequence,
      parentId: row.parent_id,
      actorId: row.actor_id,
      createdAt: row.created_at,
      ...(row.origin === INSTRUCTION_EDIT_ORIGIN
        ? { origin: INSTRUCTION_EDIT_ORIGIN, defaultVersion: null }
        : { origin: INSTRUCTION_DEFAULT_COPY_ORIGIN, defaultVersion: row.default_version }),
    }),
  )

/** A stored revision's metadata, or `null` when the row does not have the stored shape. */
export function summaryFromRow(row: unknown): InstructionRevisionSummary | null {
  const parsed = summaryRowSchema.safeParse(row)
  return parsed.success ? parsed.data : null
}

export const contentRowSchema = z.object({ content: z.string() })

/** A stored revision with its content; a row of another shape throws. */
export function revisionFromRow(row: unknown): InstructionRevision {
  const summary = summaryFromRow(row)
  const parsed = contentRowSchema.safeParse(row)
  if (!(summary && parsed.success)) unexpectedRows()
  return { ...summary, content: parsed.data.content }
}

const slotSchema = z.object({ results: z.array(z.unknown()) })

/** The `results` rows of a D1 `all()` or batch slot, or `null` for another shape. */
export function resultRows(result: unknown): readonly unknown[] | null {
  const parsed = slotSchema.safeParse(result)
  return parsed.success ? parsed.data.results : null
}

export function unexpectedRows(): never {
  throw new Error('Unexpected instruction rows')
}
