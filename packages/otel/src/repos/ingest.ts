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
import { runBatch, runChangesBatch } from './d1-batch'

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

/**
 * Insert every chunk in one D1 batch (one transaction). Each statement re-checks that the
 * ingest key is unrevoked and its Organization active, so a revocation or suspension during
 * the upload stores nothing.
 */
async function insertRows(
  d1: KitD1Database,
  table: TelemetryTable,
  projection: JsonProjection,
  key: AuthenticatedIngestKey,
  rows: readonly object[],
  extra: readonly SQL[] = [],
): Promise<number> {
  const statements = jsonChunks(rows).map(
    (json) => sql`INSERT INTO ${table} ("org_id", ${projection.columns})
      SELECT ${key.orgId}, ${projection.values} FROM json_each(${json})
      WHERE ${keyAdmitted(key)}`,
  )
  if (statements.length + extra.length === 0) return 0
  const changes = await runChangesBatch(d1, [...statements, ...extra])
  return changes.slice(0, statements.length).reduce((sum, count) => sum + count, 0)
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
  return insertRows(d1, otelEvents, EVENTS_PROJECTION, key, rows)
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
  if (!losses) return insertRows(d1, otelMetrics, METRICS_PROJECTION, key, rows)
  const extra = losses.markers.length ? [upsertLosses(key, losses.markers, losses.receivedAt)] : []
  return insertRows(d1, otelMetrics, TRACKED_METRICS_PROJECTION, key, rows, extra)
}

/**
 * Whether the ingest key is still unrevoked and its Organization active, read without writing:
 * a request that stores no row re-checks admission this way.
 */
export async function isOtelIngestKeyAdmitted(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
): Promise<boolean> {
  const [result] = await runBatch(d1, [sql`SELECT ${keyAdmitted(key)} AS admitted`])
  const rows: unknown = result && 'results' in result ? result.results : undefined
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined
  return Boolean(row && typeof row === 'object' && 'admitted' in row && row.admitted === 1)
}

/** Whether the `otel_metric_losses` set is applied to this database. */
export async function hasOtelMetricLosses(d1: KitD1Database): Promise<boolean> {
  const row = await d1
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind('otel_metric_losses')
    .first<{ present: number }>()
  return row !== null
}
