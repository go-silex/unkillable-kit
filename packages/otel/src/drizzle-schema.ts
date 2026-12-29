import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core'
import {
  OTEL_HTTP_METHODS,
  OTEL_OPERATION_CATEGORIES,
  OTEL_SPAN_KINDS,
  OTEL_SPAN_STATUS_CODES,
} from './trace-types'
import { OTEL_AGGREGATION_TEMPORALITIES, OTEL_METRIC_TYPES } from './types'

/** Applied by the opt-in catalog module `otel` (`packages/db/kit-schema/0035_otel.sql`). */
export const otelOrgSettings = sqliteTable('otel_org_settings', {
  orgId: text('org_id').notNull().primaryKey(),
  captureContent: integer('capture_content').notNull().default(0),
  retentionDays: integer('retention_days').notNull().default(90),
  updatedAt: integer('updated_at').notNull(),
})

export const otelIngestKeys = sqliteTable(
  'otel_ingest_keys',
  {
    id: text('id').notNull().primaryKey(),
    orgId: text('org_id').notNull(),
    name: text('name').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    createdByUserId: text('created_by_user_id'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
  },
  (t) => [
    unique('otel_ingest_keys_id_org_unique').on(t.id, t.orgId),
    index('idx_otel_ingest_keys_org_created').on(t.orgId, t.createdAt),
    index('idx_otel_ingest_keys_prefix').on(t.keyPrefix),
  ],
)

export const otelEvents = sqliteTable(
  'otel_events',
  {
    id: text('id').notNull().primaryKey(),
    orgId: text('org_id').notNull(),
    observedAt: integer('observed_at').notNull(),
    receivedAt: integer('received_at').notNull(),
    serviceName: text('service_name'),
    serviceVersion: text('service_version'),
    eventName: text('event_name').notNull(),
    severityText: text('severity_text'),
    userEmail: text('user_email'),
    userId: text('user_id'),
    sessionId: text('session_id'),
    promptId: text('prompt_id'),
    toolName: text('tool_name'),
    skillName: text('skill_name'),
    commandName: text('command_name'),
    mcpServer: text('mcp_server'),
    mcpTool: text('mcp_tool'),
    model: text('model'),
    success: integer('success'),
    decision: text('decision'),
    durationMs: real('duration_ms'),
    costUsd: real('cost_usd'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheCreationTokens: integer('cache_creation_tokens'),
    errorType: text('error_type'),
    errorMessage: text('error_message'),
    bodyText: text('body_text'),
    attributesJson: text('attributes_json').notNull(),
  },
  (t) => [
    unique('otel_events_id_org_unique').on(t.id, t.orgId),
    index('idx_otel_events_org_observed').on(t.orgId, t.observedAt, t.id),
    index('idx_otel_events_org_event_observed').on(t.orgId, t.eventName, t.observedAt),
    index('idx_otel_events_org_skill_observed').on(t.orgId, t.skillName, t.observedAt),
    index('idx_otel_events_org_user_observed').on(t.orgId, t.userEmail, t.observedAt),
    index('idx_otel_events_org_session').on(t.orgId, t.sessionId),
    index('idx_otel_events_org_received').on(t.orgId, t.receivedAt),
  ],
)

export const otelMetrics = sqliteTable(
  'otel_metrics',
  {
    id: text('id').notNull().primaryKey(),
    orgId: text('org_id').notNull(),
    recordedAt: integer('recorded_at').notNull(),
    /** Start of the aggregation window for cumulative or delta points, when the exporter sends it. */
    startAt: integer('start_at'),
    receivedAt: integer('received_at').notNull(),
    serviceName: text('service_name'),
    serviceVersion: text('service_version'),
    metricName: text('metric_name').notNull(),
    metricUnit: text('metric_unit'),
    // Enum options (not `$type<Alias>()`) keep the inferred row type nameable from Product apps.
    metricType: text('metric_type', { enum: OTEL_METRIC_TYPES }).notNull(),
    temporality: text('temporality', { enum: OTEL_AGGREGATION_TEMPORALITIES }),
    isMonotonic: integer('is_monotonic'),
    /** Sum and gauge: the point value. Histogram family and summary: the sum of observations. */
    value: real('value'),
    /** Histogram family and summary: the number of observations. */
    pointCount: integer('point_count'),
    userEmail: text('user_email'),
    sessionId: text('session_id'),
    model: text('model'),
    attributesJson: text('attributes_json').notNull(),
  },
  (t) => [
    unique('otel_metrics_id_org_unique').on(t.id, t.orgId),
    index('idx_otel_metrics_org_recorded').on(t.orgId, t.recordedAt, t.id),
    index('idx_otel_metrics_org_name_recorded').on(t.orgId, t.metricName, t.recordedAt),
    index('idx_otel_metrics_org_received').on(t.orgId, t.receivedAt),
  ],
)

export const otelDrizzleSchema = {
  otelOrgSettings,
  otelIngestKeys,
  otelEvents,
  otelMetrics,
}

/** Applied by the opt-in catalog module `otel_traces` (`packages/db/kit-schema/0041_otel_traces.sql`). */
export const otelSpans = sqliteTable(
  'otel_spans',
  {
    id: text('id').notNull().primaryKey(),
    orgId: text('org_id').notNull(),
    /** 32 lowercase hex characters, never all zeros. */
    traceId: text('trace_id').notNull(),
    /** 16 lowercase hex characters, never all zeros. */
    spanId: text('span_id').notNull(),
    /** Null for a root span. */
    parentSpanId: text('parent_span_id'),
    startTimeUs: integer('start_time_us').notNull(),
    endTimeUs: integer('end_time_us').notNull(),
    receivedAt: integer('received_at').notNull(),
    kind: text('kind', { enum: OTEL_SPAN_KINDS }).notNull(),
    statusCode: text('status_code', { enum: OTEL_SPAN_STATUS_CODES }).notNull(),
    serviceName: text('service_name'),
    /** The release: resource `service.version`. */
    serviceVersion: text('service_version'),
    /** Resource `deployment.environment.name` (or legacy `deployment.environment`). */
    deploymentEnvironment: text('deployment_environment'),
    operationCategory: text('operation_category', { enum: OTEL_OPERATION_CATEGORIES }),
    httpMethod: text('http_method', { enum: OTEL_HTTP_METHODS }),
    httpStatusCode: integer('http_status_code'),
  },
  (t) => [
    unique('otel_spans_id_org_unique').on(t.id, t.orgId),
    unique('otel_spans_org_trace_span_unique').on(t.orgId, t.traceId, t.spanId),
    index('idx_otel_spans_org_trace_start').on(t.orgId, t.traceId, t.startTimeUs),
    index('idx_otel_spans_org_start').on(t.orgId, t.startTimeUs, t.id),
    index('idx_otel_spans_org_received').on(t.orgId, t.receivedAt),
  ],
)

/** Compose with `otelDrizzleSchema` once the `otel_traces` set is applied. */
export const otelTracesDrizzleSchema = { otelSpans }

/**
 * Applied by the opt-in catalog module `otel_metric_losses`
 * (`packages/db/kit-schema/0043_otel_metric_losses.sql`). Empty service, environment and metric
 * together stand for every scope of the Organization. The set also adds
 * `otel_metrics.loss_tracked` (and its partial index), which `otelMetrics` does not declare so
 * that it stays valid without the set: the receiver writes it in SQL, alerts read it in SQL.
 */
export const otelMetricLosses = sqliteTable(
  'otel_metric_losses',
  {
    orgId: text('org_id').notNull(),
    serviceName: text('service_name').notNull(),
    environment: text('environment').notNull(),
    metricName: text('metric_name').notNull(),
    bucketStart: integer('bucket_start').notNull(),
    firstAt: integer('first_at').notNull(),
    lastAt: integer('last_at').notNull(),
    rejectedPoints: integer('rejected_points').notNull(),
    receivedAt: integer('received_at').notNull(),
  },
  (t) => [
    primaryKey({
      columns: [t.orgId, t.serviceName, t.environment, t.metricName, t.bucketStart],
    }),
    index('idx_otel_metric_losses_scope_last').on(
      t.orgId,
      t.serviceName,
      t.environment,
      t.metricName,
      t.lastAt,
    ),
    index('idx_otel_metric_losses_org_received').on(t.orgId, t.receivedAt),
  ],
)

/** Compose with `otelDrizzleSchema` once the `otel_metric_losses` set is applied. */
export const otelMetricLossesDrizzleSchema = { otelMetricLosses }

export type OtelOrgSettingsRow = typeof otelOrgSettings.$inferSelect
export type OtelIngestKeyRow = typeof otelIngestKeys.$inferSelect
export type OtelEventRow = typeof otelEvents.$inferSelect
export type OtelMetricRow = typeof otelMetrics.$inferSelect
export type OtelSpanRow = typeof otelSpans.$inferSelect
export type OtelMetricLossRow = typeof otelMetricLosses.$inferSelect
