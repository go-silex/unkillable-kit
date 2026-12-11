import type { ListPage } from '@kit/types'

export const DEFAULT_RETENTION_DAYS = 90
export const MIN_RETENTION_DAYS = 1
export const MAX_RETENTION_DAYS = 3650
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024
export const DEFAULT_MAX_BATCH_RECORDS = 500
export const DEFAULT_MAX_STRING_CHARS = 2048
export const DEFAULT_MAX_ATTRIBUTES_BYTES = 16_384

export type OtelMetricType = 'sum' | 'gauge' | 'histogram'

export interface OtelOrgSettings {
  orgId: string
  captureContent: boolean
  retentionDays: number
  updatedAt: number
}

export interface OtelIngestKeyRecord {
  id: string
  orgId: string
  name: string
  keyPrefix: string
  createdByUserId: string | null
  createdAt: number
  lastUsedAt: number | null
  revokedAt: number | null
}

export interface CreatedOtelIngestKey {
  key: OtelIngestKeyRecord
  /** Plaintext `otlp_…` credential shown once at creation time; never stored. */
  plaintextKey: string
}

export interface AuthenticatedIngestKey {
  keyId: string
  orgId: string
}

export interface NewOtelEventRow {
  id: string
  orgId: string
  observedAt: number
  receivedAt: number
  serviceName: string | null
  serviceVersion: string | null
  eventName: string
  severityText: string | null
  userEmail: string | null
  userId: string | null
  sessionId: string | null
  promptId: string | null
  toolName: string | null
  skillName: string | null
  commandName: string | null
  mcpServer: string | null
  mcpTool: string | null
  model: string | null
  success: number | null
  decision: string | null
  durationMs: number | null
  costUsd: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  errorType: string | null
  errorMessage: string | null
  bodyText: string | null
  attributesJson: string
}

export interface OtelEventRecord extends Omit<NewOtelEventRow, 'success' | 'attributesJson'> {
  success: boolean | null
  attributes: Record<string, unknown>
}

export interface NewOtelMetricRow {
  id: string
  orgId: string
  recordedAt: number
  receivedAt: number
  serviceName: string | null
  serviceVersion: string | null
  metricName: string
  metricUnit: string | null
  metricType: OtelMetricType
  value: number
  userEmail: string | null
  sessionId: string | null
  model: string | null
  attributesJson: string
}

export interface OtelMetricRecord extends Omit<NewOtelMetricRow, 'attributesJson'> {
  attributes: Record<string, unknown>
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
  limit?: number
  cursor?: string
}

export type OtelEventsPage = ListPage<OtelEventRecord>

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

export type OtelMetricsPage = ListPage<OtelMetricRecord>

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
  topUsers: OtelUserStat[]
  daily: OtelDailyPoint[]
}

export interface OtelPurgeResult {
  deletedEvents: number
  deletedMetrics: number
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
