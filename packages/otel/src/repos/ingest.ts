import { createDb, type KitD1Database } from '@kit/db'
import { otelDrizzleSchema, otelEvents, otelMetrics } from '../drizzle-schema'
import type { NewOtelEventRow, NewOtelMetricRow } from '../types'

// D1 caps bound parameters at ~100 per SQL statement:
// otel_events has 30 columns -> max 3 rows/INSERT (90 params);
// otel_metrics has 14 columns -> max 7 rows/INSERT (98 params).
const EVENTS_INSERT_CHUNK = 3
const METRICS_INSERT_CHUNK = 7

/** Insert normalized OTLP log event rows into D1 using parameter-safe chunks. */
export async function insertOtelEvents(
  d1: KitD1Database,
  rows: readonly NewOtelEventRow[],
): Promise<number> {
  if (rows.length === 0) return 0
  const db = createDb(d1, otelDrizzleSchema)
  for (let i = 0; i < rows.length; i += EVENTS_INSERT_CHUNK) {
    const chunk = rows.slice(i, i + EVENTS_INSERT_CHUNK) as NewOtelEventRow[]
    await db.insert(otelEvents).values(chunk)
  }
  return rows.length
}

/** Insert normalized OTLP metric data-point rows into D1 using parameter-safe chunks. */
export async function insertOtelMetrics(
  d1: KitD1Database,
  rows: readonly NewOtelMetricRow[],
): Promise<number> {
  if (rows.length === 0) return 0
  const db = createDb(d1, otelDrizzleSchema)
  for (let i = 0; i < rows.length; i += METRICS_INSERT_CHUNK) {
    const chunk = rows.slice(i, i + METRICS_INSERT_CHUNK) as NewOtelMetricRow[]
    await db.insert(otelMetrics).values(chunk)
  }
  return rows.length
}
