import { AppError, clampListLimit, decodeListCursor, takeListPage } from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { and, asc, desc, eq, gte, isNull, lt, lte, or, type SQL, sql } from 'drizzle-orm'
import { otelSpans, otelTracesDrizzleSchema } from '../drizzle-schema'
import {
  DEFAULT_TRACE_SPANS,
  type GetOtelTraceQuery,
  type ListOtelSpansQuery,
  MAX_TRACE_SPANS,
  type NewOtelSpanRow,
  type OtelSpansPage,
  type OtelTrace,
  type OtelTracesPurgeResult,
} from '../trace-types'
import type { OtelPurgeQuery } from '../types'
import { runBatch, runChangesBatch } from './d1-batch'
import { jsonChunks, jsonProjection, keyAdmitted } from './ingest'
import { assertOrgId, type MatchedOtelIngestKey, otelIngestKeyUsageStatement } from './keys'
import { purgeScope, purgeStatement } from './query'

const SPANS_PROJECTION = jsonProjection(otelSpans)
const TRACE_ID_RE = /^[0-9a-f]{32}$/
const ZERO_TRACE_ID = '0'.repeat(32)
const SPAN_ROW_ID_RE = /^sp_[0-9a-f-]{36}$/

/**
 * Atomically store normalized spans for the authenticated key's Organization, in one D1 batch
 * that also records the key's throttled use. A span already stored for the same Organization,
 * trace and span id (an exporter retry) is kept once. Returns false, writing nothing (spans or
 * key usage), when the key was revoked or its Organization suspended before the write, even when
 * no span was accepted.
 */
export async function insertOtelSpans(
  d1: KitD1Database,
  key: MatchedOtelIngestKey,
  rows: readonly NewOtelSpanRow[],
  receivedAt: number,
): Promise<boolean> {
  const admitted = keyAdmitted(key)
  const inserts = jsonChunks(rows).map(
    (json) => sql`INSERT INTO ${otelSpans} ("org_id", ${SPANS_PROJECTION.columns})
      SELECT ${key.orgId}, ${SPANS_PROJECTION.values} FROM json_each(${json})
      WHERE ${admitted}
      ON CONFLICT DO NOTHING`,
  )
  // The admission read shares the inserts' transaction, so it sees the state they were guarded by.
  const usage = otelIngestKeyUsageStatement(key, receivedAt, admitted)
  const [admission] = await runBatch(d1, [
    sql`SELECT ${admitted} AS admitted`,
    ...inserts,
    ...(usage ? [usage] : []),
  ])
  const row = admission?.results[0] as { admitted?: unknown } | undefined
  return row?.admitted === 1
}

function assertTraceId(traceId: string): string {
  const normalized = traceId.toLowerCase()
  if (!TRACE_ID_RE.test(normalized) || normalized === ZERO_TRACE_ID) {
    throw AppError.validation('Invalid trace id')
  }
  return normalized
}

/** One Organization's spans of a trace, ordered by start time, at most `limit` (≤ 1000). */
export async function getOtelTrace(
  d1: KitD1Database,
  query: GetOtelTraceQuery,
): Promise<OtelTrace> {
  const orgId = assertOrgId(query.orgId)
  const traceId = assertTraceId(query.traceId)
  const requested = query.limit ?? DEFAULT_TRACE_SPANS
  const limit = Number.isFinite(requested)
    ? Math.min(MAX_TRACE_SPANS, Math.max(1, Math.trunc(requested)))
    : DEFAULT_TRACE_SPANS
  const rows = await createDb(d1, otelTracesDrizzleSchema)
    .select()
    .from(otelSpans)
    .where(and(eq(otelSpans.orgId, orgId), eq(otelSpans.traceId, traceId)))
    .orderBy(asc(otelSpans.startTimeUs), asc(otelSpans.spanId))
    .limit(limit + 1)
  return { orgId, traceId, spans: rows.slice(0, limit), truncated: rows.length > limit }
}

/** ADR-0010 keyset: exactly `{ts, id}`, with `ts` a span start in epoch microseconds. */
function decodeSpanCursor(cursor: string): { ts: number; id: string } {
  const keyset = decodeListCursor(cursor)
  const { ts, id } = keyset
  if (
    Object.keys(keyset).length !== 2 ||
    typeof ts !== 'number' ||
    !Number.isSafeInteger(ts) ||
    ts < 1 ||
    typeof id !== 'string' ||
    !SPAN_ROW_ID_RE.test(id)
  ) {
    throw AppError.validation('Invalid cursor')
  }
  return { ts, id }
}

/** List one Organization's spans, newest start first, with ADR-0010 cursor pagination. */
export async function listOtelSpans(
  d1: KitD1Database,
  query: ListOtelSpansQuery,
): Promise<OtelSpansPage> {
  const orgId = assertOrgId(query.orgId)
  const limit = clampListLimit(query.limit)

  const predicates: SQL[] = [eq(otelSpans.orgId, orgId)]
  if (query.fromMs !== undefined) {
    predicates.push(gte(otelSpans.startTimeUs, Math.trunc(query.fromMs) * 1000))
  }
  if (query.toMs !== undefined) {
    predicates.push(lte(otelSpans.startTimeUs, Math.trunc(query.toMs) * 1000 + 999))
  }
  if (query.serviceName) predicates.push(eq(otelSpans.serviceName, query.serviceName))
  if (query.deploymentEnvironment) {
    predicates.push(eq(otelSpans.deploymentEnvironment, query.deploymentEnvironment))
  }
  if (query.statusCode) predicates.push(eq(otelSpans.statusCode, query.statusCode))
  if (query.rootOnly) predicates.push(isNull(otelSpans.parentSpanId))
  if (query.cursor) {
    const { ts, id } = decodeSpanCursor(query.cursor)
    const cursorCond = or(
      lt(otelSpans.startTimeUs, ts),
      and(eq(otelSpans.startTimeUs, ts), lt(otelSpans.id, id)),
    )
    if (cursorCond) predicates.push(cursorCond)
  }

  const rows = await createDb(d1, otelTracesDrizzleSchema)
    .select()
    .from(otelSpans)
    .where(and(...predicates))
    .orderBy(desc(otelSpans.startTimeUs), desc(otelSpans.id))
    .limit(limit + 1)
  return takeListPage(rows, limit, (row) => ({ ts: row.startTimeUs, id: row.id }))
}

/**
 * Purge spans received before each Organization's retention cutoff (the `otel_org_settings`
 * window shared with logs and metrics), at most `limit` per call. Scope as `purgeExpiredTelemetry`.
 */
export async function purgeExpiredTraces(
  d1: KitD1Database,
  input: OtelPurgeQuery = {},
): Promise<OtelTracesPurgeResult> {
  const { orgScope, nowMs, limit } = purgeScope(input)
  const [deletedSpans = 0] = await runChangesBatch(d1, [
    purgeStatement(otelSpans, orgScope, nowMs, limit),
  ])
  return { deletedSpans, hasMore: deletedSpans >= limit }
}
