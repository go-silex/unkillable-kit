import type { SQL } from 'drizzle-orm'

export const DEFAULT_RETENTION_DAYS = 90
export const MIN_RETENTION_DAYS = 1
export const MAX_RETENTION_DAYS = 3650
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024
export const DEFAULT_MAX_BATCH_RECORDS = 500
export const DEFAULT_MAX_STRING_CHARS = 2048
export const DEFAULT_MAX_ATTRIBUTES_BYTES = 16_384
export const DEFAULT_PURGE_LIMIT = 5000
export const MAX_PURGE_LIMIT = 50_000
/** Upper bound for stored token counters, so summary sums stay exact and cannot overflow. */
export const MAX_TOKEN_COUNT = 1_000_000_000_000

export const OTEL_METRIC_TYPES = [
  'sum',
  'gauge',
  'histogram',
  'exponential_histogram',
  'summary',
] as const

export type OtelMetricType = (typeof OTEL_METRIC_TYPES)[number]

export const OTEL_AGGREGATION_TEMPORALITIES = ['delta', 'cumulative'] as const

export type OtelAggregationTemporality = (typeof OTEL_AGGREGATION_TEMPORALITIES)[number]

export interface OtelOrgSettings {
  orgId: string
  captureContent: boolean
  retentionDays: number
  updatedAt: number
}

export interface AuthenticatedIngestKey {
  keyId: string
  orgId: string
}

export interface ListOtelEventsQuery {
  orgId: string
  fromMs?: number
  toMs?: number
  eventName?: string
  skillName?: string
  commandName?: string
  toolName?: string
  userEmail?: string
  sessionId?: string
  success?: boolean
  /**
   * Records linked to this trace (32 hex characters) through their OTLP `traceId`, stored as the
   * `trace_id` attribute. A lookup aid, never an authorization: results stay scoped to `orgId`.
   */
  traceId?: string
  limit?: number
  cursor?: string
}

export interface ListOtelMetricsQuery {
  orgId: string
  fromMs?: number
  toMs?: number
  metricName?: string
  userEmail?: string
  model?: string
  limit?: number
  cursor?: string
}

export interface OtelSummaryQuery {
  orgId: string
  fromMs: number
  toMs: number
  topLimit?: number
}

export interface OtelSkillStat {
  name: string
  kind: 'skill' | 'command'
  count: number
  errorCount: number
  avgDurationMs: number | null
}

export interface OtelToolStat {
  toolName: string
  count: number
  errorCount: number
  avgDurationMs: number | null
}

export interface OtelUserStat {
  userEmail: string
  eventCount: number
  sessionCount: number
  costUsd: number
  inputTokens: number
  outputTokens: number
}

export interface OtelDailyPoint {
  day: string
  eventCount: number
  errorCount: number
  costUsd: number
  inputTokens: number
  outputTokens: number
}

export interface OtelSummary {
  orgId: string
  fromMs: number
  toMs: number
  totals: {
    events: number
    sessions: number
    users: number
    errors: number
    costUsd: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
  }
  topSkills: OtelSkillStat[]
  topTools: OtelToolStat[]
  topUsers: OtelUserStat[]
  daily: OtelDailyPoint[]
}

export interface OtelPurgeQuery {
  /** Purge one Organization; omitted purges every Organization that has issued an ingest key. */
  orgId?: string
  nowMs?: number
  /** Maximum rows deleted per table in this call (default 5000, at most 50000). */
  limit?: number
}

export interface OtelTelemetryPurgeQuery extends OtelPurgeQuery {
  /**
   * Trusted, server-authored `SELECT` naming events that may expire before their Organization's
   * retention. It projects `org_id`, `event_id` (text) and `retention_days` (a whole number of
   * days, 1 to 3650); other values confer nothing. Bind values, never build it from request
   * input, and pass the same `nowMs` here when it reads the clock.
   */
  earlyEvents?: SQL
}

export interface OtelPurgeResult {
  deletedEvents: number
  deletedMetrics: number
  /** True when a table reached `limit`; call again to continue. */
  hasMore: boolean
}

export interface OtelMetricLossesPurgeResult {
  deletedLosses: number
  /** True when `limit` rows were deleted; call again to continue. */
  hasMore: boolean
}

export interface OtlpStatusResponse {
  code: number
  message: string
}

export interface OtlpLogsResponse {
  partialSuccess?: {
    rejectedLogRecords: number
    errorMessage: string
  }
}

export interface OtlpMetricsResponse {
  partialSuccess?: {
    rejectedDataPoints: number
    errorMessage: string
  }
}
