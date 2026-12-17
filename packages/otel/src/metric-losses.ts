/**
 * Bounded markers of the metric data points a request did not store (ADR-0030 D7), so a reader
 * scoped to an Organization, service and environment can tell a period it holds every point of
 * from one that lost points. A marker carries no metric value.
 */

/** Width of a loss bucket, aligned on the Unix epoch. */
export const METRIC_LOSS_BUCKET_MS = 300_000
/** At most this many markers per request, whatever the number of points it rejects. */
export const MAX_METRIC_LOSS_MARKERS = 32
/** The stored attribute a lost point's environment is read from, as scoped readers filter it. */
export const METRIC_LOSS_ENVIRONMENT_KEY = 'deployment.environment.name'
const MAX_SCOPE_CHARS = 256

/**
 * Lost points of one scope between `firstAt` and `lastAt` (inclusive, epoch ms), keyed by the
 * bucket of `firstAt`. Empty `serviceName`, `environment` and `metricName` stand for every scope
 * of the Organization.
 */
export interface OtelMetricLoss {
  serviceName: string
  environment: string
  metricName: string
  bucketStart: number
  firstAt: number
  lastAt: number
  rejectedPoints: number
}

interface MetricLossScope {
  serviceName: string
  environment: string
  metricName: string
}

interface Range {
  firstAt: number
  lastAt: number
  points: number
}

interface ScopeLosses extends MetricLossScope {
  buckets: Map<number, Range>
}

const ANY_SCOPE: MetricLossScope = { serviceName: '', environment: '', metricName: '' }

const bucketOf = (time: number) => time - (time % METRIC_LOSS_BUCKET_MS)

function addRange(buckets: Map<number, Range>, bucket: number, range: Range) {
  const current = buckets.get(bucket)
  if (!current) {
    buckets.set(bucket, { ...range })
    return
  }
  current.firstAt = Math.min(current.firstAt, range.firstAt)
  current.lastAt = Math.max(current.lastAt, range.lastAt)
  current.points += range.points
}

/**
 * Merge sorted ranges into at most `budget`, joining across the smallest gaps first, so that
 * every lost point stays inside a marker; a merged marker may also cover times without loss.
 */
function mergeRanges(ranges: Range[], budget: number): Range[] {
  if (ranges.length <= budget) return ranges
  const cuts = new Set(
    ranges
      .slice(1)
      .map((range, index) => ({ index: index + 1, gap: range.firstAt - ranges[index]!.lastAt }))
      .sort((a, b) => b.gap - a.gap || a.index - b.index)
      .slice(0, budget - 1)
      .map((cut) => cut.index),
  )
  const merged: Range[] = []
  for (const [index, range] of ranges.entries()) {
    const last = merged.at(-1)
    if (last && !cuts.has(index)) {
      last.lastAt = Math.max(last.lastAt, range.lastAt)
      last.points += range.points
    } else merged.push({ ...range })
  }
  return merged
}

/** Accumulates the lost points of one request; `markers` bounds what it writes. */
export class MetricLossCollector {
  private readonly scopes = new Map<string, ScopeLosses>()

  /**
   * Record one lost point. A scope whose service or environment is absent is not recorded: a
   * stored point without them matches no scoped reader. A value too long to store as a scope
   * widens the marker to every scope of the Organization.
   */
  add(
    serviceName: string | null,
    environment: string | null,
    metricName: string,
    time: number,
  ): void {
    if (!(serviceName && environment)) return
    const fits = [serviceName, environment, metricName].every(
      (value) => value.length > 0 && value.length <= MAX_SCOPE_CHARS,
    )
    const scope = fits ? { serviceName, environment, metricName } : ANY_SCOPE
    const key = JSON.stringify([scope.serviceName, scope.environment, scope.metricName])
    let losses = this.scopes.get(key)
    if (!losses) {
      losses = { ...scope, buckets: new Map() }
      this.scopes.set(key, losses)
    }
    addRange(losses.buckets, bucketOf(time), { firstAt: time, lastAt: time, points: 1 })
  }

  /**
   * At most `MAX_METRIC_LOSS_MARKERS` markers covering every recorded point: past that many
   * scopes, the later ones fold into a marker for every scope, then each scope's buckets merge
   * across their smallest gaps.
   */
  markers(): OtelMetricLoss[] {
    let scopes = [...this.scopes.values()]
    if (scopes.length > MAX_METRIC_LOSS_MARKERS) {
      // Every scope past the first ones, and an existing marker for every scope, fold into one.
      const any: ScopeLosses = { ...ANY_SCOPE, buckets: new Map() }
      const kept = scopes
        .slice(0, MAX_METRIC_LOSS_MARKERS - 1)
        .filter((scope) => scope.metricName !== '')
      for (const scope of scopes) {
        if (kept.includes(scope)) continue
        for (const [bucket, range] of scope.buckets) addRange(any.buckets, bucket, range)
      }
      scopes = [...kept, any]
    }
    const budget = Math.floor(MAX_METRIC_LOSS_MARKERS / scopes.length)
    return scopes.flatMap((scope) => {
      const ranges = [...scope.buckets.values()].sort((a, b) => a.firstAt - b.firstAt)
      return mergeRanges(ranges, budget).map((range) => ({
        serviceName: scope.serviceName,
        environment: scope.environment,
        metricName: scope.metricName,
        bucketStart: bucketOf(range.firstAt),
        firstAt: range.firstAt,
        lastAt: range.lastAt,
        rejectedPoints: range.points,
      }))
    })
  }
}
