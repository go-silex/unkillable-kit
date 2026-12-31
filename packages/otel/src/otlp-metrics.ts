import {
  METRIC_LOSS_ENVIRONMENT_KEY,
  MetricLossCollector,
  type OtelMetricLoss,
} from './metric-losses'
import {
  type ParseLimits,
  type ParseOtlpOptions,
  type ResourceContext,
  resolveLimits,
  resourceContext,
  rowAttributesJson,
} from './otlp-parser'
import {
  asString,
  firstString,
  type OtlpDistributionDataPoint,
  type OtlpMetric,
  type OtlpMetricsRequest,
  type OtlpNumberDataPoint,
  otlpMetricsRequestSchema,
  parseInt64,
  parseTemporality,
  parseUnixNanoToMs,
} from './otlp-schemas'
import { boundStoredText } from './privacy/stored-text'
import type { NewOtelMetricRow } from './repos/rows'
import { decodeOtlpAttributes } from './sanitize'
import type { OtelAggregationTemporality, OtelMetricType } from './types'

export { otlpMetricsRequestSchema } from './otlp-schemas'

export interface ParsedOtlpMetrics {
  metrics: NewOtelMetricRow[]
  /** Data points not stored: invalid values, unsupported metric data, or over the batch cap. */
  rejectedCount: number
  /** Bounded markers of the rejected data points' scopes and times (ADR-0030 D7). */
  losses: OtelMetricLoss[]
}

/** One data point; `value` and `pointCount` both null means the point carries no usable number. */
interface MetricPoint {
  type: OtelMetricType
  value: number | null
  pointCount: number | null
  temporality: OtelAggregationTemporality | null
  isMonotonic: number | null
  point: OtlpNumberDataPoint | OtlpDistributionDataPoint
}

function numberValue(dp: OtlpNumberDataPoint): number | null {
  if (typeof dp.asDouble === 'number' && Number.isFinite(dp.asDouble)) return dp.asDouble
  return parseInt64(dp.asInt)
}

/** ProtoJSON omits a zero `count`; a present count must be an exact non-negative int64. */
function pointCountOf(dp: OtlpDistributionDataPoint): number | null {
  if (dp.count === null || dp.count === undefined) return 0
  const count = parseInt64(dp.count)
  return count !== null && count >= 0 ? count : null
}

function* sumAndGaugePoints(metric: OtlpMetric): Generator<MetricPoint> {
  const temporality = parseTemporality(metric.sum?.aggregationTemporality)
  const isMonotonic = metric.sum?.isMonotonic === true ? 1 : 0
  for (const point of metric.sum?.dataPoints ?? []) {
    yield {
      type: 'sum',
      value: numberValue(point),
      pointCount: null,
      temporality,
      isMonotonic,
      point,
    }
  }
  for (const point of metric.gauge?.dataPoints ?? []) {
    const value = numberValue(point)
    yield { type: 'gauge', value, pointCount: null, temporality: null, isMonotonic: null, point }
  }
}

function distributionPoint(
  type: OtelMetricType,
  point: OtlpDistributionDataPoint,
  temporality: OtelAggregationTemporality | null,
): MetricPoint {
  const pointCount = pointCountOf(point)
  // Summary `sum` is a plain double (absent = 0); histogram `sum` is optional.
  const rawSum = type === 'summary' ? (point.sum ?? 0) : point.sum
  const value = typeof rawSum === 'number' && Number.isFinite(rawSum) ? rawSum : null
  return pointCount === null
    ? { type, value: null, pointCount: null, temporality, isMonotonic: null, point }
    : { type, value, pointCount, temporality, isMonotonic: null, point }
}

function* distributionPoints(metric: OtlpMetric): Generator<MetricPoint> {
  const histogram = metric.histogram
  for (const point of histogram?.dataPoints ?? []) {
    yield distributionPoint('histogram', point, parseTemporality(histogram?.aggregationTemporality))
  }
  const exponential = metric.exponentialHistogram
  for (const point of exponential?.dataPoints ?? []) {
    const temporality = parseTemporality(exponential?.aggregationTemporality)
    yield distributionPoint('exponential_histogram', point, temporality)
  }
  for (const point of metric.summary?.dataPoints ?? []) {
    yield distributionPoint('summary', point, null)
  }
}

function hasKnownData(metric: OtlpMetric): boolean {
  return Boolean(
    metric.sum || metric.gauge || metric.histogram || metric.exponentialHistogram || metric.summary,
  )
}

function toMetricRow(
  metric: OtlpMetric,
  mp: MetricPoint,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
): NewOtelMetricRow {
  const dpAttrs = decodeOtlpAttributes(mp.point.attributes, limits.maxString)
  const resAttrs = resource.attrs
  return {
    id: `mt_${crypto.randomUUID()}`,
    orgId: options.orgId,
    recordedAt: parseUnixNanoToMs(mp.point.timeUnixNano) ?? options.receivedAt,
    startAt: parseUnixNanoToMs(mp.point.startTimeUnixNano),
    receivedAt: options.receivedAt,
    serviceName: resource.serviceName,
    serviceVersion: resource.serviceVersion,
    metricName: boundStoredText(metric.name, 256),
    metricUnit: asString(metric.unit, 64),
    metricType: mp.type,
    temporality: mp.temporality,
    isMonotonic: mp.isMonotonic,
    value: mp.value,
    pointCount: mp.pointCount,
    userEmail: firstString([dpAttrs, resAttrs], ['user.email', 'user_email'], 320),
    sessionId: firstString([dpAttrs, resAttrs], ['session.id', 'session_id'], 256),
    model: firstString([dpAttrs, resAttrs], ['model', 'gen_ai.request.model'], 256),
    attributesJson: rowAttributesJson(dpAttrs, resource, options, limits),
  }
}

function* metricsOf(
  scopes: readonly { metrics?: readonly OtlpMetric[] | null }[] | null | undefined,
): Generator<OtlpMetric> {
  for (const sm of scopes ?? []) yield* sm.metrics ?? []
}

/**
 * Record a rejected point under the scope and time its row would have had. The environment is
 * read from the `attributes_json` the row would have stored, after the same merge and byte caps,
 * so the marker matches exactly the readers the row would have matched.
 */
function recordLoss(
  metric: OtlpMetric,
  mp: MetricPoint,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  losses: MetricLossCollector,
): void {
  const dpAttrs = decodeOtlpAttributes(mp.point.attributes, limits.maxString)
  const stored = JSON.parse(rowAttributesJson(dpAttrs, resource, options, limits)) as Record<
    string,
    unknown
  >
  const environment = stored[METRIC_LOSS_ENVIRONMENT_KEY]
  const time = parseUnixNanoToMs(mp.point.timeUnixNano) ?? options.receivedAt
  losses.add(
    resource.serviceName,
    typeof environment === 'string' ? environment : null,
    boundStoredText(metric.name, 256),
    time,
  )
}

/**
 * The rows a request stores. `admitted` counts every point the batch cap let through, including
 * those `keep` then excluded, so an exclusion never frees a slot for a later point.
 */
interface MetricBatch {
  rows: NewOtelMetricRow[]
  admitted: number
  keep: ((row: NewOtelMetricRow) => boolean) | undefined
  losses: MetricLossCollector
}

/** Append a metric's usable, kept points and return how many points it did not store. */
function appendMetricRows(
  metric: OtlpMetric,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  batch: MetricBatch,
): number {
  let rejected = hasKnownData(metric) ? 0 : 1
  for (const points of [sumAndGaugePoints(metric), distributionPoints(metric)]) {
    for (const point of points) {
      const usable = point.value !== null || point.pointCount !== null
      if (usable && batch.admitted < limits.maxBatch) {
        batch.admitted += 1
        const row = toMetricRow(metric, point, resource, options, limits)
        if (!batch.keep || batch.keep(row)) {
          batch.rows.push(row)
          continue
        }
      }
      rejected += 1
      recordLoss(metric, point, resource, options, limits, batch.losses)
    }
  }
  return rejected
}

/** Validate and normalize an OTLP/HTTP JSON `/v1/metrics` payload into D1 rows. */
export function parseOtlpMetricsRequest(
  payload: unknown,
  options: ParseOtlpOptions,
): ParsedOtlpMetrics {
  return normalizeOtlpMetrics(otlpMetricsRequestSchema.parse(payload), options)
}

/**
 * Normalize validated wire or JSON points, using the same caps and privacy rules. `keep`, the
 * ingest selection (ADR-0030 D8), sees each normalized row the cap admitted; a row it excludes is
 * counted and marked as lost like a rejected point.
 */
export function normalizeOtlpMetrics(
  parsed: OtlpMetricsRequest,
  options: ParseOtlpOptions,
  keep?: (row: NewOtelMetricRow) => boolean,
): ParsedOtlpMetrics {
  const limits = resolveLimits(options)
  const batch: MetricBatch = { rows: [], admitted: 0, keep, losses: new MetricLossCollector() }
  let rejectedCount = 0
  for (const rm of parsed.resourceMetrics ?? []) {
    const resource = resourceContext(rm.resource?.attributes, options, limits)
    for (const metric of metricsOf(rm.scopeMetrics)) {
      rejectedCount += appendMetricRows(metric, resource, options, limits, batch)
    }
  }
  return { metrics: batch.rows, rejectedCount, losses: batch.losses.markers() }
}
