import { baOrganization } from '@kit/auth/schema'
import type { KitD1Database } from '@kit/db'
import { getTableColumns, type SQL, sql } from 'drizzle-orm'
import { otelEvents, otelIngestKeys, otelMetrics, type otelSpans } from '../drizzle-schema'
import type { AuthenticatedIngestKey, NewOtelEventRow, NewOtelMetricRow } from '../types'
import { runChangesBatch } from './d1-batch'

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
): Promise<number> {
  const statements = jsonChunks(rows).map(
    (json) => sql`INSERT INTO ${table} ("org_id", ${projection.columns})
      SELECT ${key.orgId}, ${projection.values} FROM json_each(${json})
      WHERE ${keyAdmitted(key)}`,
  )
  if (statements.length === 0) return 0
  const changes = await runChangesBatch(d1, statements)
  return changes.reduce((sum, count) => sum + count, 0)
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

/** Atomically store normalized OTLP metric points; same revocation contract as events. */
export function insertOtelMetrics(
  d1: KitD1Database,
  key: AuthenticatedIngestKey,
  rows: readonly NewOtelMetricRow[],
): Promise<number> {
  return insertRows(d1, otelMetrics, METRICS_PROJECTION, key, rows)
}
