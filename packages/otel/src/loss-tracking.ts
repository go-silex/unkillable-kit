import type { KitD1Database } from '@kit/db'
import { METRIC_LOSS_BUCKET_MS } from './metric-losses'
import { hasOtelMetricLosses, startOtelMetricLossTracking } from './repos/ingest'

/** Whether a metrics request at `receivedAt` writes loss markers; `lossy` when it rejected points. */
export type LossesApplied = (
  db: KitD1Database,
  receivedAt: number,
  lossy: boolean,
) => Promise<boolean>

/**
 * Per database: until the `otel_metric_losses` set is seen applied, re-checks it on every request
 * that rejected points and at most once per bucket otherwise. Once seen, closes the migration's
 * open row one bucket after this request, so requests the previous receiver version still
 * finishes stay covered, then writes markers.
 */
export function trackLosses(): LossesApplied {
  const seen = new WeakSet<KitD1Database>()
  const nextCheck = new WeakMap<KitD1Database, number>()
  return async (db, receivedAt, lossy) => {
    if (seen.has(db)) return true
    if (!lossy && (nextCheck.get(db) ?? 0) > receivedAt) return false
    nextCheck.set(db, receivedAt + METRIC_LOSS_BUCKET_MS)
    if (!(await hasOtelMetricLosses(db))) return false
    await startOtelMetricLossTracking(db, receivedAt + METRIC_LOSS_BUCKET_MS)
    seen.add(db)
    return true
  }
}
