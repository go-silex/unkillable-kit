import { TRUNCATED_KEY } from './attributes-json'
import { LOG_QUERY_KEYS } from './otlp-parser'
import type { NewOtelEventRow, NewOtelMetricRow } from './repos/rows'

/**
 * Which normalized records an ingest stores (ADR-0030 D8). Each predicate receives one frozen
 * row as it would be stored: bound to the authenticated key's Organization (`orgId`) and already
 * privacy-filtered, never the raw payload or the credential. `true` keeps the row, `false`
 * excludes it; anything else, or a throw, fails the request without writing a row.
 */
export interface OtelIngestSelection {
  logs?: (record: Readonly<NewOtelEventRow>) => boolean
  metrics?: (point: Readonly<NewOtelMetricRow>) => boolean
  /** Exact top-level keys to omit from a kept log's attributes JSON; [] keeps it intact. */
  omitLogAttributes?: (record: Readonly<NewOtelEventRow>) => readonly string[]
}

/** A selection rule threw or gave an invalid answer; the request stores nothing. */
export class SelectionError extends Error {}

const RESERVED = new Set([...LOG_QUERY_KEYS, 'trace_id', 'span_id', TRUNCATED_KEY])

function omitAttributes(row: NewOtelEventRow, keys: readonly string[]): NewOtelEventRow {
  if (!Array.isArray(keys)) throw new SelectionError('Expected log attribute names')
  if (keys.length === 0) return row
  const attributes = JSON.parse(row.attributesJson) as Record<string, unknown>
  let changed = false
  for (const key of keys) {
    if (typeof key !== 'string' || !key || RESERVED.has(key)) {
      throw new SelectionError('Invalid or reserved log attribute name')
    }
    if (!Object.hasOwn(attributes, key)) continue
    Reflect.deleteProperty(attributes, key)
    changed = true
  }
  return changed ? { ...row, attributesJson: JSON.stringify(attributes) } : row
}

/** Compact the capped batch in order. Only the Kit can produce a replacement row. */
export function selectLogs(
  events: NewOtelEventRow[],
  { logs, omitLogAttributes }: OtelIngestSelection,
): number {
  if (!logs && !omitLogAttributes) return 0
  let kept = 0
  try {
    for (const event of events) {
      const row = Object.freeze(event)
      if (logs && !shouldKeep(row, logs)) continue
      events[kept++] = omitLogAttributes ? omitAttributes(row, omitLogAttributes(row)) : row
    }
  } catch (cause) {
    throw new SelectionError('OTLP selection failed', { cause })
  }
  const excluded = events.length - kept
  events.length = kept
  return excluded
}

function shouldKeep<T>(row: Readonly<T>, predicate: (row: Readonly<T>) => boolean) {
  const kept = predicate(row)
  if (typeof kept !== 'boolean') throw new SelectionError('OTLP selection must return a boolean')
  return kept
}

/** A selection predicate that freezes what it reads, refuses a non-boolean and counts exclusions. */
export interface Selector<T> {
  keep: (row: T) => boolean
  excluded: number
}

export function selector<T extends object>(predicate: (row: Readonly<T>) => boolean): Selector<T> {
  const state: Selector<T> = {
    excluded: 0,
    keep(row) {
      try {
        const kept = shouldKeep(Object.freeze(row), predicate)
        if (!kept) state.excluded += 1
        return kept
      } catch (cause) {
        throw new SelectionError('OTLP selection failed', { cause })
      }
    },
  }
  return state
}

/** Partial-success message: existing rejections first, then exclusions, never counted twice. */
export function partialMessage(rejected: string | null, excluded: number, unit: string): string {
  const parts = rejected === null ? [] : [rejected]
  if (excluded > 0) parts.push(`${excluded} ${unit} excluded by the ingestion selection`)
  return parts.join('; ')
}
