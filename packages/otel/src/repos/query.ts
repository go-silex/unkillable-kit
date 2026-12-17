import {
  AppError,
  clampListLimit,
  decodeListCursor,
  isRepresentableEpochMs,
  takeListPage,
} from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { and, desc, eq, gte, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import {
  type OtelEventRow,
  type OtelMetricRow,
  otelDrizzleSchema,
  otelEvents,
  otelIngestKeys,
  otelMetricLosses,
  otelMetrics,
  otelOrgSettings,
  type otelSpans,
} from '../drizzle-schema'
import { traceIdOrNull } from '../trace-ids'
import {
  DEFAULT_PURGE_LIMIT,
  DEFAULT_RETENTION_DAYS,
  type ListOtelEventsQuery,
  type ListOtelMetricsQuery,
  MAX_PURGE_LIMIT,
  type OtelEventRecord,
  type OtelEventsPage,
  type OtelMetricLossesPurgeResult,
  type OtelMetricRecord,
  type OtelMetricsPage,
  type OtelPurgeQuery,
  type OtelPurgeResult,
} from '../types'
import { runChangesBatch } from './d1-batch'
import { assertOrgId } from './keys'

const DAY_MS = 86_400_000
const EVENT_ID_RE = /^ev_[0-9a-f-]{36}$/
const METRIC_ID_RE = /^mt_[0-9a-f-]{36}$/

function parseAttributesJson(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

function toEventRecord(row: OtelEventRow): OtelEventRecord {
  const { success, attributesJson, ...rest } = row
  return {
    ...rest,
    success: success === null ? null : success === 1,
    attributes: parseAttributesJson(attributesJson),
  }
}

function toMetricRecord(row: OtelMetricRow): OtelMetricRecord {
  const { isMonotonic, attributesJson, ...rest } = row
  return {
    ...rest,
    isMonotonic: isMonotonic === null ? null : isMonotonic === 1,
    attributes: parseAttributesJson(attributesJson),
  }
}

/** ADR-0010 keyset: exactly `{ts, id}`, with an id from the listed table's own domain. */
function decodeTimeIdCursor(cursor: string, idPattern: RegExp): { ts: number; id: string } {
  const keyset = decodeListCursor(cursor)
  const { ts, id } = keyset
  if (
    Object.keys(keyset).length !== 2 ||
    typeof ts !== 'number' ||
    !isRepresentableEpochMs(ts) ||
    typeof id !== 'string' ||
    !idPattern.test(id)
  ) {
    throw AppError.validation('Invalid cursor')
  }
  return { ts, id }
}

/** Field filters of an event listing, after the Organization predicate. */
function eventFilters(query: ListOtelEventsQuery): SQL[] {
  const predicates: SQL[] = []
  if (query.fromMs !== undefined)
    predicates.push(gte(otelEvents.observedAt, Math.trunc(query.fromMs)))
  if (query.toMs !== undefined) predicates.push(lte(otelEvents.observedAt, Math.trunc(query.toMs)))
  if (query.eventName) predicates.push(eq(otelEvents.eventName, query.eventName))
  if (query.skillName) predicates.push(eq(otelEvents.skillName, query.skillName))
  if (query.commandName) predicates.push(eq(otelEvents.commandName, query.commandName))
  if (query.toolName) predicates.push(eq(otelEvents.toolName, query.toolName))
  if (query.userEmail) predicates.push(eq(otelEvents.userEmail, query.userEmail))
  if (query.sessionId) predicates.push(eq(otelEvents.sessionId, query.sessionId))
  if (query.success !== undefined) predicates.push(eq(otelEvents.success, query.success ? 1 : 0))
  if (query.traceId !== undefined) {
    const traceId = traceIdOrNull(query.traceId)
    if (!traceId) throw AppError.validation('Invalid trace id')
    predicates.push(sql`json_extract(${otelEvents.attributesJson}, '$.trace_id') = ${traceId}`)
  }
  return predicates
}

/** List normalized OTLP events for one Organization with ADR-0010 cursor pagination. */
export async function listOtelEvents(
  d1: KitD1Database,
  query: ListOtelEventsQuery,
): Promise<OtelEventsPage> {
  const orgId = assertOrgId(query.orgId)
  const limit = clampListLimit(query.limit)

  const predicates: SQL[] = [eq(otelEvents.orgId, orgId), ...eventFilters(query)]
  if (query.cursor) {
    const { ts, id } = decodeTimeIdCursor(query.cursor, EVENT_ID_RE)
    const cursorCond = or(
      lt(otelEvents.observedAt, ts),
      and(eq(otelEvents.observedAt, ts), lt(otelEvents.id, id)),
    )
    if (cursorCond) predicates.push(cursorCond)
  }

  const rows = await createDb(d1, otelDrizzleSchema)
    .select()
    .from(otelEvents)
    .where(and(...predicates))
    .orderBy(desc(otelEvents.observedAt), desc(otelEvents.id))
    .limit(limit + 1)

  return takeListPage(rows.map(toEventRecord), limit, (row) => ({ ts: row.observedAt, id: row.id }))
}

/** List normalized OTLP metrics for one Organization with ADR-0010 cursor pagination. */
export async function listOtelMetrics(
  d1: KitD1Database,
  query: ListOtelMetricsQuery,
): Promise<OtelMetricsPage> {
  const orgId = assertOrgId(query.orgId)
  const limit = clampListLimit(query.limit)

  const predicates: SQL[] = [eq(otelMetrics.orgId, orgId)]
  if (query.fromMs !== undefined)
    predicates.push(gte(otelMetrics.recordedAt, Math.trunc(query.fromMs)))
  if (query.toMs !== undefined) predicates.push(lte(otelMetrics.recordedAt, Math.trunc(query.toMs)))
  if (query.metricName) predicates.push(eq(otelMetrics.metricName, query.metricName))
  if (query.userEmail) predicates.push(eq(otelMetrics.userEmail, query.userEmail))
  if (query.model) predicates.push(eq(otelMetrics.model, query.model))

  if (query.cursor) {
    const { ts, id } = decodeTimeIdCursor(query.cursor, METRIC_ID_RE)
    const cursorCond = or(
      lt(otelMetrics.recordedAt, ts),
      and(eq(otelMetrics.recordedAt, ts), lt(otelMetrics.id, id)),
    )
    if (cursorCond) predicates.push(cursorCond)
  }

  const rows = await createDb(d1, otelDrizzleSchema)
    .select()
    .from(otelMetrics)
    .where(and(...predicates))
    .orderBy(desc(otelMetrics.recordedAt), desc(otelMetrics.id))
    .limit(limit + 1)

  return takeListPage(rows.map(toMetricRecord), limit, (row) => ({
    ts: row.recordedAt,
    id: row.id,
  }))
}

/** Delete at most `limit` rows received before each in-scope Organization's retention cutoff. */
export function purgeStatement(
  table: typeof otelEvents | typeof otelMetrics | typeof otelSpans | typeof otelMetricLosses,
  orgScope: SQL,
  nowMs: number,
  limit: number,
): SQL {
  return sql`DELETE FROM ${table} WHERE rowid IN (
    SELECT t.rowid FROM ${orgScope} AS o
    JOIN ${table} AS t ON t.org_id = o.org_id
    WHERE t.received_at < ${nowMs} - COALESCE(
      (SELECT s.retention_days FROM ${otelOrgSettings} AS s WHERE s.org_id = o.org_id),
      ${DEFAULT_RETENTION_DAYS}
    ) * ${DAY_MS}
    LIMIT ${limit})`
}

/** Organization scope, clock and bounded row limit shared by the retention purges. */
export function purgeScope(input: OtelPurgeQuery): { orgScope: SQL; nowMs: number; limit: number } {
  const orgScope =
    input.orgId === undefined
      ? sql`(SELECT DISTINCT org_id FROM ${otelIngestKeys})`
      : sql`(SELECT ${assertOrgId(input.orgId)} AS org_id)`
  return {
    orgScope,
    nowMs: Math.trunc(input.nowMs ?? Date.now()),
    limit: Math.min(MAX_PURGE_LIMIT, Math.max(1, Math.trunc(input.limit ?? DEFAULT_PURGE_LIMIT))),
  }
}

/**
 * Purge expired events and metrics in one bounded transaction, using each Organization's
 * retention window. With `orgId`, only that Organization; otherwise every Organization that has
 * issued an ingest key (keys are revoked, never deleted, so telemetry always has one).
 */
export async function purgeExpiredTelemetry(
  d1: KitD1Database,
  input: OtelPurgeQuery = {},
): Promise<OtelPurgeResult> {
  const { orgScope, nowMs, limit } = purgeScope(input)
  const [deletedEvents = 0, deletedMetrics = 0] = await runChangesBatch(d1, [
    purgeStatement(otelEvents, orgScope, nowMs, limit),
    purgeStatement(otelMetrics, orgScope, nowMs, limit),
  ])
  return {
    deletedEvents,
    deletedMetrics,
    hasMore: deletedEvents >= limit || deletedMetrics >= limit,
  }
}

/**
 * Purge metric loss markers last updated before each Organization's retention cutoff, at most
 * `limit` per call. Requires the `otel_metric_losses` set; scope as `purgeExpiredTelemetry`.
 */
export async function purgeExpiredMetricLosses(
  d1: KitD1Database,
  input: OtelPurgeQuery = {},
): Promise<OtelMetricLossesPurgeResult> {
  const { orgScope, nowMs, limit } = purgeScope(input)
  const [deletedLosses = 0] = await runChangesBatch(d1, [
    purgeStatement(otelMetricLosses, orgScope, nowMs, limit),
  ])
  return { deletedLosses, hasMore: deletedLosses >= limit }
}
