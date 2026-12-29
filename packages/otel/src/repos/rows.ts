/**
 * Rows the repositories store, derived from the Drizzle tables, and the records they return. Kept
 * apart from `../types.ts` and `../trace-types.ts`, whose constants the tables import, so that no
 * import cycle forms. Column semantics are documented on the tables in `../drizzle-schema.ts`.
 */
import type { ListPage } from '@kit/types'
import type { OtelEventRow, OtelIngestKeyRow, OtelMetricRow, OtelSpanRow } from '../drizzle-schema'

/** One event to store: every column set, `null` when unknown. */
export type NewOtelEventRow = OtelEventRow

export interface OtelEventRecord extends Omit<NewOtelEventRow, 'success' | 'attributesJson'> {
  success: boolean | null
  attributes: Record<string, unknown>
}

export type OtelEventsPage = ListPage<OtelEventRecord>

/** One metric point to store: every column set, `null` when unknown. */
export type NewOtelMetricRow = OtelMetricRow

export interface OtelMetricRecord extends Omit<NewOtelMetricRow, 'isMonotonic' | 'attributesJson'> {
  isMonotonic: boolean | null
  attributes: Record<string, unknown>
}

export type OtelMetricsPage = ListPage<OtelMetricRecord>

/**
 * One stored span: a structural projection without names, messages, attributes or events.
 * Times are epoch microseconds, exact for OTLP nanosecond timestamps truncated to the microsecond.
 */
export type NewOtelSpanRow = OtelSpanRow

export type OtelSpanRecord = NewOtelSpanRow

export type OtelSpansPage = ListPage<OtelSpanRecord>

export interface OtelTrace {
  orgId: string
  traceId: string
  /** Empty when the Organization stores no span of this trace. */
  spans: OtelSpanRecord[]
  /** True when the trace holds more spans than `limit`. */
  truncated: boolean
}

/** Public view of an ingest key: an allowlist, so a new private column is never exposed. */
export type OtelIngestKeyRecord = Pick<
  OtelIngestKeyRow,
  | 'id'
  | 'orgId'
  | 'name'
  | 'keyPrefix'
  | 'createdByUserId'
  | 'createdAt'
  | 'lastUsedAt'
  | 'revokedAt'
>

export interface CreatedOtelIngestKey {
  key: OtelIngestKeyRecord
  /** Plaintext `otlp_…` credential shown once at creation time; never stored. */
  plaintextKey: string
}
