import * as z from 'zod'
import { INSTRUCTION_TRIAL_FAILURES, type InstructionTrial } from '../types'
import { unexpectedRows } from './rows'

const positive = z.number().int().positive()
const base = {
  id: z.string(),
  revision_id: z.string(),
  actor_id: z.string(),
  day: z.string(),
  reserved_at: z.number().int(),
  profile: z.string(),
  max_attempts: positive,
  output_tokens: positive,
  total_tokens: positive,
}
const finished = {
  attempts: positive,
  tokens: z.number().int().nonnegative(),
  finished_at: z.number().int(),
}
const trialRowSchema = z
  .union([
    z.object({
      ...base,
      outcome: z.null(),
      failure: z.null(),
      attempts: z.null(),
      tokens: z.null(),
      finished_at: z.null(),
    }),
    z.object({ ...base, ...finished, outcome: z.literal('succeeded'), failure: z.null() }),
    z.object({
      ...base,
      ...finished,
      outcome: z.literal('failed'),
      failure: z.enum(INSTRUCTION_TRIAL_FAILURES),
    }),
  ])
  .transform((row): InstructionTrial => {
    const reservation = {
      id: row.id,
      revisionId: row.revision_id,
      actorId: row.actor_id,
      day: row.day,
      reservedAt: row.reserved_at,
      profile: row.profile,
      ceiling: {
        attempts: row.max_attempts,
        outputTokens: row.output_tokens,
        totalTokens: row.total_tokens,
      },
    }
    if (row.outcome === null)
      return {
        ...reservation,
        outcome: 'unfinished',
        failure: null,
        attempts: null,
        tokens: null,
        finishedAt: null,
      }
    const finish = { attempts: row.attempts, tokens: row.tokens, finishedAt: row.finished_at }
    return row.outcome === 'succeeded'
      ? { ...reservation, ...finish, outcome: 'succeeded', failure: null }
      : { ...reservation, ...finish, outcome: 'failed', failure: row.failure }
  })

/** A stored trial; a row of another shape throws. */
export function trialFromRow(row: unknown): InstructionTrial {
  const parsed = trialRowSchema.safeParse(row)
  return parsed.success ? parsed.data : unexpectedRows()
}
