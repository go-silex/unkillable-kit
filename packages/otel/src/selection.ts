import type { KitD1Database } from '@kit/db'
import { isOtelIngestKeyAdmitted } from './repos/ingest'
import type { AuthenticatedIngestKey, NewOtelEventRow, NewOtelMetricRow } from './types'

/**
 * Which normalized records an ingest stores (ADR-0030 D8). Each predicate receives one frozen
 * row as it would be stored: bound to the authenticated key's Organization (`orgId`) and already
 * privacy-filtered, never the raw payload or the credential. `true` keeps the row, `false`
 * excludes it; anything else, or a throw, fails the request without writing a row.
 */
export interface OtelIngestSelection {
  logs?: (record: Readonly<NewOtelEventRow>) => boolean
  metrics?: (point: Readonly<NewOtelMetricRow>) => boolean
}

/** A selection predicate threw or did not answer a boolean; the request stores nothing. */
export class SelectionError extends Error {}

/** A selection predicate that freezes what it reads, refuses a non-boolean and counts exclusions. */
export interface Selector<T> {
  keep: (row: T) => boolean
  excluded: number
}

export function selector<T extends object>(predicate: (row: Readonly<T>) => boolean): Selector<T> {
  const state: Selector<T> = {
    excluded: 0,
    keep(row) {
      let kept: unknown
      try {
        kept = predicate(Object.freeze(row))
      } catch (cause) {
        throw new SelectionError('OTLP selection failed', { cause })
      }
      if (typeof kept !== 'boolean') {
        throw new SelectionError('OTLP selection must return a boolean')
      }
      if (!kept) state.excluded += 1
      return kept
    },
  }
  return state
}

/**
 * Whether a write that stored no row had lost admission. A kept row it could not store proves
 * it; a batch the selection fully excluded wrote nothing to prove it, so it re-checks and answers
 * 401 like a kept one. Without exclusions nothing changes.
 */
export async function lostAdmission(
  db: KitD1Database,
  key: AuthenticatedIngestKey,
  kept: number,
  excluded: number,
): Promise<boolean> {
  if (kept > 0) return true
  return excluded > 0 && !(await isOtelIngestKeyAdmitted(db, key))
}

/** Partial-success message: existing rejections first, then exclusions, never counted twice. */
export function partialMessage(rejected: string | null, excluded: number, unit: string): string {
  const parts = rejected === null ? [] : [rejected]
  if (excluded > 0) parts.push(`${excluded} ${unit} excluded by the ingestion selection`)
  return parts.join('; ')
}
