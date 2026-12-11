import { index, integer, real, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'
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
    value: real('value'),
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

export type OtelOrgSettingsRow = typeof otelOrgSettings.$inferSelect
export type OtelIngestKeyRow = typeof otelIngestKeys.$inferSelect
export type OtelEventRow = typeof otelEvents.$inferSelect
export type OtelMetricRow = typeof otelMetrics.$inferSelect
