import {
  AppError,
  clampListLimit,
  decodeListCursor,
  isRepresentableEpochMs,
  takeListPage,
} from '@kit/core'
import { createDb, type KitD1Database } from '@kit/db'
import { and, desc, eq, gte, lt, lte, or, type SQL } from 'drizzle-orm'
import {
  type OtelEventRow,
  type OtelMetricRow,
  otelDrizzleSchema,
  otelEvents,
  otelMetrics,
} from '../drizzle-schema'
import type {
  ListOtelEventsQuery,
  ListOtelMetricsQuery,
  OtelEventRecord,
  OtelEventsPage,
  OtelMetricRecord,
  OtelMetricsPage,
  OtelPurgeResult,
} from '../types'
import { getOtelOrgSettings } from './keys'

const DAY_MS = 86_400_000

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
  const { attributesJson, ...rest } = row
  return {
    ...rest,
    attributes: parseAttributesJson(attributesJson),
  }
}

function decodeTimeIdCursor(cursor: string): { ts: number; id: string } {
  const keyset = decodeListCursor(cursor)
  const ts = keyset.ts
  const id = keyset.id
  if (typeof ts !== 'number' || !isRepresentableEpochMs(ts) || typeof id !== 'string' || !id) {
    throw AppError.validation('Invalid cursor')
  }
  return { ts, id }
}

/** List normalized OTLP events for one Organization with ADR-0010 cursor pagination. */
export async function listOtelEvents(
  d1: KitD1Database,
  query: ListOtelEventsQuery,
): Promise<OtelEventsPage> {
  const orgId = query.orgId.trim()
  if (!orgId) throw AppError.validation('Invalid organization id')
  const limit = clampListLimit(query.limit)

  const predicates: SQL[] = [eq(otelEvents.orgId, orgId)]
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

  if (query.cursor) {
    const { ts, id } = decodeTimeIdCursor(query.cursor)
    const cursorCond = or(
      lt(otelEvents.observedAt, ts),
      and(eq(otelEvents.observedAt, ts), lt(otelEvents.id, id)),
    )
    if (cursorCond) predicates.push(cursorCond)
  }

  const db = createDb(d1, otelDrizzleSchema)
  const rows = await db
    .select()
    .from(otelEvents)
    .where(and(...predicates))
    .orderBy(desc(otelEvents.observedAt), desc(otelEvents.id))
    .limit(limit + 1)

  const records = rows.map(toEventRecord)
  return takeListPage(records, limit, (row) => ({ ts: row.observedAt, id: row.id }))
}

/** List normalized OTLP metrics for one Organization with ADR-0010 cursor pagination. */
export async function listOtelMetrics(
  d1: KitD1Database,
  query: ListOtelMetricsQuery,
): Promise<OtelMetricsPage> {
  const orgId = query.orgId.trim()
  if (!orgId) throw AppError.validation('Invalid organization id')
  const limit = clampListLimit(query.limit)

  const predicates: SQL[] = [eq(otelMetrics.orgId, orgId)]
  if (query.fromMs !== undefined)
    predicates.push(gte(otelMetrics.recordedAt, Math.trunc(query.fromMs)))
  if (query.toMs !== undefined) predicates.push(lte(otelMetrics.recordedAt, Math.trunc(query.toMs)))
  if (query.metricName) predicates.push(eq(otelMetrics.metricName, query.metricName))
  if (query.userEmail) predicates.push(eq(otelMetrics.userEmail, query.userEmail))
  if (query.model) predicates.push(eq(otelMetrics.model, query.model))

  if (query.cursor) {
    const { ts, id } = decodeTimeIdCursor(query.cursor)
    const cursorCond = or(
      lt(otelMetrics.recordedAt, ts),
      and(eq(otelMetrics.recordedAt, ts), lt(otelMetrics.id, id)),
    )
    if (cursorCond) predicates.push(cursorCond)
  }

  const db = createDb(d1, otelDrizzleSchema)
  const rows = await db
    .select()
    .from(otelMetrics)
    .where(and(...predicates))
    .orderBy(desc(otelMetrics.recordedAt), desc(otelMetrics.id))
    .limit(limit + 1)

  const records = rows.map(toMetricRecord)
  return takeListPage(records, limit, (row) => ({ ts: row.recordedAt, id: row.id }))
}

/** Purge expired events and metrics for one Organization using its configured retention window. */
export async function purgeExpiredTelemetry(
  d1: KitD1Database,
  input: { orgId: string; nowMs?: number },
): Promise<OtelPurgeResult> {
  const orgId = input.orgId.trim()
  if (!orgId) throw AppError.validation('Invalid organization id')
  const settings = await getOtelOrgSettings(d1, orgId)
  const nowMs = Math.trunc(input.nowMs ?? Date.now())
  const cutoffMs = Math.max(0, nowMs - settings.retentionDays * DAY_MS)

  const db = createDb(d1, otelDrizzleSchema)
  const deletedEventsRows = await db
    .delete(otelEvents)
    .where(and(eq(otelEvents.orgId, orgId), lt(otelEvents.receivedAt, cutoffMs)))
    .returning({ id: otelEvents.id })

  const deletedMetricsRows = await db
    .delete(otelMetrics)
    .where(and(eq(otelMetrics.orgId, orgId), lt(otelMetrics.receivedAt, cutoffMs)))
    .returning({ id: otelMetrics.id })

  return {
    deletedEvents: deletedEventsRows.length,
    deletedMetrics: deletedMetricsRows.length,
  }
}
