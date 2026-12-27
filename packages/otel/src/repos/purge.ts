import type { KitD1Database } from '@kit/db'
import { type SQL, sql } from 'drizzle-orm'
import {
  otelEvents,
  otelIngestKeys,
  otelMetricLosses,
  otelMetrics,
  otelOrgSettings,
  type otelSpans,
} from '../drizzle-schema'
import {
  DEFAULT_PURGE_LIMIT,
  DEFAULT_RETENTION_DAYS,
  MAX_PURGE_LIMIT,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type OtelMetricLossesPurgeResult,
  type OtelPurgeQuery,
  type OtelPurgeResult,
  type OtelTelemetryPurgeQuery,
} from '../types'
import { dialect, runChangesBatch } from './d1-batch'
import { assertOrgId } from './keys'

const DAY_MS = 86_400_000

type PurgeableTable =
  typeof otelEvents | typeof otelMetrics | typeof otelSpans | typeof otelMetricLosses

/** Select at most `limit` rows received before each in-scope Organization's retention cutoff. */
function expiredRows(table: PurgeableTable, orgScope: SQL, nowMs: number, limit: number): SQL {
  return sql`SELECT t.rowid FROM ${orgScope} AS o
    JOIN ${table} AS t ON t.org_id = o.org_id
    WHERE t.received_at < ${nowMs} - COALESCE(
      (SELECT s.retention_days FROM ${otelOrgSettings} AS s WHERE s.org_id = o.org_id),
      ${DEFAULT_RETENTION_DAYS}
    ) * ${DAY_MS}
    LIMIT ${limit}`
}

/** Delete at most `limit` rows received before each in-scope Organization's retention cutoff. */
export function purgeStatement(
  table: PurgeableTable,
  orgScope: SQL,
  nowMs: number,
  limit: number,
): SQL {
  return sql`DELETE FROM ${table} WHERE rowid IN (${expiredRows(table, orgScope, nowMs, limit)})`
}

/**
 * Select at most `limit` distinct in-scope events that `earlyEvents` lets expire. `MATERIALIZED`
 * evaluates each evidence row once, so the duration checked is the duration applied. `CROSS JOIN`
 * makes SQLite start from the evidence and look each event up by id. The casts keep a projected
 * affinity or collation from loosening the match. Bound numbers arrive as REAL, so a whole REAL
 * is a valid duration.
 */
function earlyExpiredEvents(earlyEvents: SQL, orgScope: SQL, nowMs: number, limit: number): SQL {
  return sql`WITH kit_early_events AS MATERIALIZED (SELECT * FROM (${earlyEvents}))
    SELECT DISTINCT t.rowid FROM kit_early_events AS e
    CROSS JOIN ${otelEvents} AS t
      ON t.id = CAST(e.event_id AS TEXT) COLLATE BINARY
      AND t.org_id = CAST(e.org_id AS TEXT) COLLATE BINARY
    WHERE typeof(e.event_id) = 'text' AND typeof(e.org_id) = 'text'
      AND t.org_id IN (SELECT o.org_id FROM ${orgScope} AS o)
      AND typeof(e.retention_days) IN ('integer', 'real')
      AND e.retention_days = CAST(e.retention_days AS INTEGER)
      AND e.retention_days BETWEEN ${MIN_RETENTION_DAYS} AND ${MAX_RETENTION_DAYS}
      AND t.received_at < ${nowMs} - e.retention_days * ${DAY_MS}
    LIMIT ${limit}`
}

/**
 * The event purge with early expiry. Each branch stops at `limit`, so a backlog in one is never
 * read whole; `UNION` counts an event eligible through both once.
 *
 * The first statement reads no row. Inside the DELETE, a column missing from the evidence would
 * resolve to the row being deleted and match every event; compiled alone, the same mistake is an
 * error that fails the batch. Drizzle names are safe through `dialect`; a hand-written double
 * quote could still turn a missing column into a string, so it is refused.
 */
export function earlyEventPurge(
  earlyEvents: SQL,
  orgScope: SQL,
  nowMs: number,
  limit: number,
): SQL[] {
  if (dialect.sqlToQuery(earlyEvents).sql.includes('"')) {
    throw new Error('earlyEvents must not contain double quotes: use Drizzle names, bind values')
  }
  return [
    sql`SELECT e.org_id, e.event_id, e.retention_days FROM (${earlyEvents}) AS e LIMIT 0`,
    sql`DELETE FROM ${otelEvents} WHERE rowid IN (
      SELECT * FROM (${expiredRows(otelEvents, orgScope, nowMs, limit)})
      UNION
      SELECT * FROM (${earlyExpiredEvents(earlyEvents, orgScope, nowMs, limit)})
      LIMIT ${limit})`,
  ]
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
 * `earlyEvents` can only add events to the purge; metrics never use it.
 */
export async function purgeExpiredTelemetry(
  d1: KitD1Database,
  input: OtelTelemetryPurgeQuery = {},
): Promise<OtelPurgeResult> {
  const { orgScope, nowMs, limit } = purgeScope(input)
  const eventStatements = input.earlyEvents
    ? earlyEventPurge(input.earlyEvents, orgScope, nowMs, limit)
    : [purgeStatement(otelEvents, orgScope, nowMs, limit)]
  const changes = await runChangesBatch(d1, [
    ...eventStatements,
    purgeStatement(otelMetrics, orgScope, nowMs, limit),
  ])
  const [deletedEvents = 0, deletedMetrics = 0] = changes.slice(-2)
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
