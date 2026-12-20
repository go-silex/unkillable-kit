import { baOrganization } from '@kit/auth/schema'
import type { KitD1Database } from '@kit/db'
import { getTableColumns, type SQL, sql } from 'drizzle-orm'
import {
  otelEvents,
  otelIngestKeys,
  otelMetricLosses,
  otelMetrics,
  type otelSpans,
} from '../drizzle-schema'
import type { OtelMetricLoss } from '../metric-losses'
import type { AuthenticatedIngestKey, NewOtelEventRow, NewOtelMetricRow } from '../types'
import { changesOf, runBatch } from './d1-batch'

/**
 * Rows travel as one bound JSON array per statement (`json_each`), so each INSERT binds 4
 * parameters whatever the row count. 600k UTF-16 units stay under D1's 2 MB value limit.
 */
const MAX_JSON_CHUNK_CHARS = 600_000

type TelemetryTable = typeof otelEvents | typeof otelMetrics | typeof otelSpans

export interface JsonProjection {
  columns: SQL
  values: SQL
}

/** Column list and `json_extract` projection for every column except `org_id` (bound from the key). */
export function jsonProjection(table: TelemetryTable): JsonProjection {
  const columns = Object.entries(getTableColumns(table)).filter(([field]) => field !== 'orgId')
  return {
    columns: sql.raw(columns.map(([, column]) => `"${column.name}"`).join(', ')),
    values: sql.raw(columns.map(([field]) => `json_extract(value, '$.${field}')`).join(', ')),
  }
}

const EVENTS_PROJECTION = jsonProjection(otelEvents)
const METRICS_PROJECTION = jsonProjection(otelMetrics)
/** Rows of a receiver that records its losses; `loss_tracked` comes with the `otel_metric_losses` set. */
const TRACKED_METRICS_PROJECTION: JsonProjection = {
  columns: sql`${METRICS_PROJECTION.columns}, "loss_tracked"`,
  values: sql`${METRICS_PROJECTION.values}, 1`,
}

export function jsonChunks(rows: readonly object[]): string[] {
  const chunks: string[] = []
  let parts: string[] = []
  let size = 2
  for (const row of rows) {
    const json = JSON.stringify(row)
    if (parts.length > 0 && size + json.length + 1 > MAX_JSON_CHUNK_CHARS) {
      chunks.push(`[${parts.join(',')}]`)
      parts = []
      size = 2
    }
    parts.push(json)
    size += json.length + 1
  }
  if (parts.length > 0) chunks.push(`[${parts.join(',')}]`)
  return chunks
}

/** True while the ingest key is unrevoked and its Organization active. */
export function keyAdmitted(key: AuthenticatedIngestKey): SQL {
  return sql`EXISTS (SELECT 1 FROM ${otelIngestKeys}
    INNER JOIN ${baOrganization} ON ${baOrganization.id} = ${otelIngestKeys.orgId}
    WHERE ${otelIngestKeys.id} = ${key.keyId} AND ${otelIngestKeys.orgId} = ${key.orgId}
      AND ${otelIngestKeys.revokedAt} IS NULL AND ${baOrganization.status} = 'active')`
}

/** What one ingest write stored, and whether the key was admitted in that same transaction. */
export interface OtelIngestWrite {
  stored: number
  admitted: boolean
}

function admittedOf(result: object | undefined): boolean {
  const rows: unknown = result && 'results' in result ? result.results : undefined
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined
  return Boolean(row && typeof row === 'object' && 'admitted' in row && row.admitted === 1)
}

/**
 * Insert every chunk in one D1 batch (one transaction). Each statement re-checks that the
 * ingest key is unrevoked and its Organization active, so a revocation or suspension during
 * the upload stores nothing. Rows that could not be stored mean admission was lost. A write
 * with no row to prove it (`confirmAdmission`, e.g. a fully excluded request) reads admission
 * in the same batch, after its other statements, so the answer matches what they committed.
 */
async function writeRows(
  d1: KitD1Database,
  table: TelemetryTable,
  projection: JsonProjection,
  key: AuthenticatedIngestKey,
  rows: readonly object[],
  extra: readonly SQL[],
  confirmAdmission: boolean,
): Promise<OtelIngestWrite> {
  const statements = jsonChunks(rows).map(
    (json) => sql`INSERT INTO ${table} ("org_id", ${projection.columns})
      SELECT ${key.orgId}, ${projection.values} FROM json_each(${json})
      WHERE ${keyAdmitted(key)}`,
  )
  const check = confirmAdmission ? [sql`SELECT ${keyAdmitted(key)} AS admitted`] : []
  const batch = [...statements, ...extra, ...check]
  if (batch.length === 0) return { stored: 0, admitted: true }
  const results = await runBatch(d1, batch)
  const stored = results.slice(0, statements.length).reduce((sum, r) => sum + changesOf(r), 0)
  if (confirmAdmission) return { stored, admitted: admittedOf(results.at(-1)) }
  return { stored, admitted: stored > 0 || rows.length === 0 }
}

/**
 * Merge loss markers into `otel_metric_losses`, one row per scope and bucket: the range widens,
 * the count adds up (saturating) and `received_at` keeps the latest receipt. Bound to the key's
 * Organization and admission like the points.
 */
function upsertLosses(
  key: AuthenticatedIngestKey,
  losses: readonly OtelMetricLoss[],
  receivedAt: number,
): SQL {
  const t = otelMetricLosses
  return sql`INSERT INTO ${t} (org_id, service_name, environment, metric_name, bucket_start,
      first_at, last_at, rejected_points, received_at)
    SELECT ${key.orgId}, json_extract(value, '$.serviceName'), json_extract(value, '$.environment'),
      json_extract(value, '$.metricName'), json_extract(value, '$.bucketStart'),
      json_extract(value, '$.firstAt'), json_extract(value, '$.lastAt'),
      json_extract(value, '$.rejectedPoints'), ${receivedAt}
    FROM json_each(${JSON.stringify(losses)})
    WHERE ${keyAdmitted(key)}
    ON CONFLICT (org_id, service_name, environment, metric_name, bucket_start) DO UPDATE SET
      first_at = min(first_at, excluded.first_at),
      last_at = max(last_at, excluded.last_at),
      rejected_points = min(rejected_points + excluded.rejected_points, 9007199254740991),
      received_at = max(received_at, excluded.received_at)`
}

/**
 * Atomically store normalized OTLP log events for the authenticated key's Organization.
 * Returns the stored row count: 0 for non-empty input means the key was revoked or its Organization suspended meanwhile.
 */
export function insertOtelEvents(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
  rows: readonly NewOtelEventRow[],
): Promise<number> {
  return writeOtelEvents(d1, key, rows, false).then((write) => write.stored)
}

/** `insertOtelEvents` that also reports admission, read in the write's transaction when asked. */
export function writeOtelEvents(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
  rows: readonly NewOtelEventRow[],
  confirmAdmission: boolean,
): Promise<OtelIngestWrite> {
  return writeRows(d1, otelEvents, EVENTS_PROJECTION, key, rows, [], confirmAdmission)
}

/**
 * Atomically store normalized OTLP metric points; same revocation contract as events. With
 * `losses`, which requires the `otel_metric_losses` set, the request records its losses: the
 * markers of every point it rejected (none when it rejected none) commit in the same transaction
 * and the points are stored as `loss_tracked`. Without it they are not, so application alerts
 * treat every window up to one bucket after their receipt as possibly lossy. Returns the stored
 * point count.
 */
export function insertOtelMetrics(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
  rows: readonly NewOtelMetricRow[],
  losses?: { markers: readonly OtelMetricLoss[]; receivedAt: number },
): Promise<number> {
  return writeOtelMetrics(d1, key, rows, losses, false).then((write) => write.stored)
}

/** `insertOtelMetrics` that also reports admission, read in the write's transaction when asked. */
export function writeOtelMetrics(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
  rows: readonly NewOtelMetricRow[],
  losses: { markers: readonly OtelMetricLoss[]; receivedAt: number } | undefined,
  confirmAdmission: boolean,
): Promise<OtelIngestWrite> {
  if (!losses) {
    return writeRows(d1, otelMetrics, METRICS_PROJECTION, key, rows, [], confirmAdmission)
  }
  const extra = losses.markers.length ? [upsertLosses(key, losses.markers, losses.receivedAt)] : []
  const projection = TRACKED_METRICS_PROJECTION
  return writeRows(d1, otelMetrics, projection, key, rows, extra, confirmAdmission)
}

/** Whether the `otel_metric_losses` set is applied to this database. */
export async function hasOtelMetricLosses(d1: KitD1Database): Promise<boolean> {
  const row = await d1
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind('otel_metric_losses')
    .first<{ present: number }>()
  return row !== null
}
