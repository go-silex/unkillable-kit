import { is, SQL, sql } from 'drizzle-orm'
import * as z from 'zod'
import type { SlackSessionActor } from './types'

export type SlackExclusiveUserLinks = Readonly<{
  /**
   * Narrows who may link. Returns a self-contained SQL condition over the same database, never a
   * precomputed result; anything but true refuses. Trusted server code: bind every value.
   */
  guard?: (actor: SlackSessionActor) => SQL
}>

const policy = z.strictObject({
  guard: z.custom((value) => typeof value === 'function').optional(),
})

/** A mistyped policy must not silently fall back to replaceable links. */
export function validExclusiveUserLinks(value: unknown): boolean {
  return value === undefined || policy.safeParse(value).success
}

/** The App's condition, isolated so that neither OR nor NULL can widen the write. */
export function appGuard(actor: SlackSessionActor, { guard }: SlackExclusiveUserLinks): SQL {
  if (!guard) return sql`1`
  const condition: unknown = guard(actor)
  if (!is(condition, SQL)) throw new TypeError('exclusiveUserLinks.guard must return SQL')
  return sql`((${condition}) IS TRUE)`
}
