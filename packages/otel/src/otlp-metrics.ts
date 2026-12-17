import {
  METRIC_LOSS_ENVIRONMENT_KEY,
  MetricLossCollector,
  type OtelMetricLoss,
} from './metric-losses'
import {
  firstString,
  type ParseLimits,
  type ParseOtlpOptions,
  type ResourceContext,
  resolveLimits,
  resourceContext,
  rowAttributesJson,
} from './otlp-parser'
import {
  asString,
  type OtlpDistributionDataPoint,
  type OtlpMetric,
  type OtlpMetricsRequest,
  type OtlpNumberDataPoint,
  otlpMetricsRequestSchema,
  parseInt64,
  parseTemporality,
  parseUnixNanoToMs,
} from './otlp-schemas'
import { boundStoredText, decodeOtlpAttributes, sanitizeAttributes } from './sanitize'
import type { NewOtelMetricRow, OtelAggregationTemporality, OtelMetricType } from './types'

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

/** Sanitized environment of each resource with a lost point, read once per resource. */
const resourceEnvironments = new WeakMap<ResourceContext, string | null>()

/** The sanitized environment attribute of `attrs`: undefined when absent, null when not a string. */
function environmentOf(
  attrs: Record<string, unknown>,
  options: ParseOtlpOptions,
  limits: ParseLimits,
): string | null | undefined {
  const sanitized = sanitizeAttributes(attrs, {
    captureContent: options.captureContent,
    maxStringChars: limits.maxString,
  })
  if (!(METRIC_LOSS_ENVIRONMENT_KEY in sanitized)) return undefined
  const environment = sanitized[METRIC_LOSS_ENVIRONMENT_KEY]
  return typeof environment === 'string' ? environment : null
}

/**
 * Record a rejected point under the scope and time its row would have had: the point's own
 * environment attribute overrides the resource's, as in `attributes_json`.
 */
function recordLoss(
  metric: OtlpMetric,
  mp: MetricPoint,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  losses: MetricLossCollector,
): void {
  let environment = mp.point.attributes?.length
    ? environmentOf(decodeOtlpAttributes(mp.point.attributes, limits.maxString), options, limits)
    : undefined
  if (environment === undefined) {
    environment = resourceEnvironments.get(resource)
    if (environment === undefined) {
      environment = environmentOf(resource.attrs, options, limits) ?? null
      resourceEnvironments.set(resource, environment)
    }
  }
  const time = parseUnixNanoToMs(mp.point.timeUnixNano) ?? options.receivedAt
  losses.add(resource.serviceName, environment, boundStoredText(metric.name, 256), time)
}

/** Append a metric's usable points to `rows` and return how many points it rejected. */
function appendMetricRows(
  metric: OtlpMetric,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
  rows: NewOtelMetricRow[],
  losses: MetricLossCollector,
): number {
  let rejected = hasKnownData(metric) ? 0 : 1
  for (const points of [sumAndGaugePoints(metric), distributionPoints(metric)]) {
    for (const point of points) {
      const usable = point.value !== null || point.pointCount !== null
      if (usable && rows.length < limits.maxBatch) {
        rows.push(toMetricRow(metric, point, resource, options, limits))
      } else {
        rejected += 1
        recordLoss(metric, point, resource, options, limits, losses)
      }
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

/** Normalize validated wire or JSON points, using the same caps and privacy rules. */
export function normalizeOtlpMetrics(
  parsed: OtlpMetricsRequest,
  options: ParseOtlpOptions,
): ParsedOtlpMetrics {
  const limits = resolveLimits(options)
  const metrics: NewOtelMetricRow[] = []
  const losses = new MetricLossCollector()
  let rejectedCount = 0
  for (const rm of parsed.resourceMetrics ?? []) {
    const resource = resourceContext(rm.resource?.attributes, options, limits)
    for (const metric of metricsOf(rm.scopeMetrics)) {
      rejectedCount += appendMetricRows(metric, resource, options, limits, metrics, losses)
    }
  }
  return { metrics, rejectedCount, losses: losses.markers() }
}
