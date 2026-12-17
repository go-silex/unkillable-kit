import type { KitD1Database } from '@kit/db'
import { METRIC_LOSS_BUCKET_MS } from './metric-losses'
import { hasOtelMetricLosses } from './repos/ingest'

/** Whether a metrics request at `receivedAt` records its losses; `lossy` when it rejected points. */
export type LossesApplied = (
  db: KitD1Database,
  receivedAt: number,
  lossy: boolean,
) => Promise<boolean>

/**
 * Per database: until the `otel_metric_losses` set is seen applied, re-checks it on every request
 * that rejected points and at most once per bucket otherwise. Requests served before stay
 * untracked, which alerts read as possibly lossy.
 */
export function trackLosses(): LossesApplied {
  const seen = new WeakSet<KitD1Database>()
  const nextCheck = new WeakMap<KitD1Database, number>()
  return async (db, receivedAt, lossy) => {
    if (seen.has(db)) return true
    if (!lossy && (nextCheck.get(db) ?? 0) > receivedAt) return false
    nextCheck.set(db, receivedAt + METRIC_LOSS_BUCKET_MS)
    if (!(await hasOtelMetricLosses(db))) return false
    seen.add(db)
    return true
  }
}
