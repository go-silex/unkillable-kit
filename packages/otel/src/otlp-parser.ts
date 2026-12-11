import {
  asBoolInt,
  asNonNegInt,
  asNumber,
  asString,
  extractToolParams,
  type OtlpLogRecord,
  type OtlpMetric,
  otlpLogsRequestSchema,
  otlpMetricsRequestSchema,
  parseUnixNanoToMs,
} from './otlp-schemas'
import {
  cleanBoundedString,
  decodeOtlpAttributes,
  type OtlpAnyValueInput,
  type OtlpKeyValueInput,
  sanitizeAttributes,
  serializeBoundedAttributes,
} from './sanitize'
import {
  DEFAULT_MAX_ATTRIBUTES_BYTES,
  DEFAULT_MAX_BATCH_RECORDS,
  DEFAULT_MAX_STRING_CHARS,
  type NewOtelEventRow,
  type NewOtelMetricRow,
  type OtelMetricType,
} from './types'

export { otlpLogsRequestSchema, otlpMetricsRequestSchema, parseUnixNanoToMs } from './otlp-schemas'

export interface ParseOtlpOptions {
  orgId: string
  receivedAt: number
  captureContent: boolean
  maxBatchRecords?: number
  maxStringChars?: number
  maxAttributesBytes?: number
}

export interface ParsedOtlpLogs {
  events: NewOtelEventRow[]
  rejectedCount: number
}

export interface ParsedOtlpMetrics {
  metrics: NewOtelMetricRow[]
  rejectedCount: number
}

interface ParseLimits {
  maxBatch: number
  maxString: number
  maxAttrBytes: number
}

/** Resource attributes decoded once and shared by every record of that resource. */
interface ResourceContext {
  attrs: Record<string, unknown>
  serviceName: string | null
  serviceVersion: string | null
}

/** One numeric data point; `value` is NaN when the point carries no usable number. */
interface MetricPoint {
  type: OtelMetricType
  value: number
  timeUnixNano: string | number | null | undefined
  attributes: readonly OtlpKeyValueInput[] | null | undefined
}

const EVENT_NAME_RE = /^[A-Za-z0-9._:/-]+$/
const MAX_BODY_TEXT_CHARS = 4096

function resolveLimits(options: ParseOtlpOptions): ParseLimits {
  return {
    maxBatch: options.maxBatchRecords ?? DEFAULT_MAX_BATCH_RECORDS,
    maxString: options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS,
    maxAttrBytes: options.maxAttributesBytes ?? DEFAULT_MAX_ATTRIBUTES_BYTES,
  }
}

function resourceContext(
  attributes: readonly OtlpKeyValueInput[] | null | undefined,
  maxString: number,
): ResourceContext {
  const attrs = decodeOtlpAttributes(attributes, maxString)
  return {
    attrs,
    serviceName: asString(attrs['service.name'], 256),
    serviceVersion: asString(attrs['service.version'], 128),
  }
}

function firstString(
  sources: readonly Record<string, unknown>[],
  keys: readonly string[],
  maxChars: number,
): string | null {
  for (const src of sources) {
    for (const key of keys) {
      const value = asString(src[key], maxChars)
      if (value !== null) return value
    }
  }
  return null
}

function resolveEventName(
  recAttrs: Record<string, unknown>,
  body: OtlpAnyValueInput | null | undefined,
): string {
  const named = firstString([recAttrs], ['event.name', 'name'], 256)
  if (named) return named
  const bodyStr = asString(body?.stringValue, 256)
  return bodyStr && EVENT_NAME_RE.test(bodyStr) ? bodyStr : 'log'
}

function resolveBodyText(
  body: OtlpAnyValueInput | null | undefined,
  eventName: string,
  captureContent: boolean,
): string | null {
  if (!captureContent) return null
  const raw = typeof body?.stringValue === 'string' ? body.stringValue.trim() : null
  if (!raw || raw === eventName) return null
  return cleanBoundedString(raw, MAX_BODY_TEXT_CHARS)
}

function toEventRow(
  rec: OtlpLogRecord,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
): NewOtelEventRow {
  const recAttrs = decodeOtlpAttributes(rec.attributes, limits.maxString)
  const resAttrs = resource.attrs
  const toolParams = extractToolParams(recAttrs)
  const eventName = resolveEventName(recAttrs, rec.body)
  const sanitized = sanitizeAttributes(
    { ...resAttrs, ...recAttrs },
    { captureContent: options.captureContent, maxStringChars: limits.maxString },
  )

  return {
    id: `ev_${crypto.randomUUID()}`,
    orgId: options.orgId,
    observedAt: parseUnixNanoToMs(rec.timeUnixNano ?? rec.observedTimeUnixNano, options.receivedAt),
    receivedAt: options.receivedAt,
    serviceName: resource.serviceName,
    serviceVersion: resource.serviceVersion,
    eventName,
    severityText: asString(rec.severityText, 64),
    userEmail: firstString([recAttrs, resAttrs], ['user.email', 'user_email'], 320),
    userId: firstString([recAttrs, resAttrs], ['user.id', 'user.account_uuid', 'user_id'], 256),
    sessionId: firstString([recAttrs, resAttrs], ['session.id', 'session_id'], 256),
    promptId: firstString([recAttrs], ['prompt.id', 'prompt_id'], 256),
    toolName: firstString([recAttrs], ['tool_name', 'tool.name'], 256),
    skillName: firstString(
      [recAttrs, toolParams],
      ['tool_parameters.skill_name', 'skill_name', 'skill.name', 'skill'],
      256,
    ),
    commandName: firstString([recAttrs, toolParams], ['command_name', 'command.name'], 256),
    mcpServer: firstString(
      [recAttrs, toolParams],
      ['mcp_server_name', 'tool_parameters.mcp_server_name', 'mcp.server'],
      256,
    ),
    mcpTool: firstString(
      [recAttrs, toolParams],
      ['mcp_tool_name', 'tool_parameters.mcp_tool_name', 'mcp.tool'],
      256,
    ),
    model: firstString([recAttrs, resAttrs], ['model', 'gen_ai.request.model'], 256),
    success: asBoolInt(recAttrs.success),
    decision: firstString([recAttrs], ['decision'], 64),
    durationMs: asNumber(recAttrs.duration_ms ?? recAttrs['duration.ms'], 0),
    costUsd: asNumber(recAttrs.cost_usd ?? recAttrs['cost.usd'], 0),
    inputTokens: asNonNegInt(recAttrs.input_tokens),
    outputTokens: asNonNegInt(recAttrs.output_tokens),
    cacheReadTokens: asNonNegInt(recAttrs.cache_read_tokens),
    cacheCreationTokens: asNonNegInt(recAttrs.cache_creation_tokens),
    errorType: firstString([recAttrs], ['error_type', 'error.type'], 256),
    errorMessage: firstString([recAttrs], ['error', 'error.message', 'error_message'], 2048),
    bodyText: resolveBodyText(rec.body, eventName, options.captureContent),
    attributesJson: serializeBoundedAttributes(sanitized, limits.maxAttrBytes),
  }
}

/** Validate and normalize an OTLP/HTTP JSON `/v1/logs` payload into D1 rows. */
export function parseOtlpLogsRequest(payload: unknown, options: ParseOtlpOptions): ParsedOtlpLogs {
  const parsed = otlpLogsRequestSchema.parse(payload)
  const limits = resolveLimits(options)
  const events: NewOtelEventRow[] = []
  let rejectedCount = 0

  for (const rl of parsed.resourceLogs) {
    const resource = resourceContext(rl.resource?.attributes, limits.maxString)
    for (const sl of rl.scopeLogs ?? []) {
      for (const rec of sl.logRecords ?? []) {
        if (events.length >= limits.maxBatch) {
          rejectedCount += 1
          continue
        }
        events.push(toEventRow(rec, resource, options, limits))
      }
    }
  }

  return { events, rejectedCount }
}

/** Integer fields arrive as JSON strings (int64) or numbers; absent yields NaN. */
function optionalNumber(value: string | number | null | undefined): number {
  return value === null || value === undefined ? Number.NaN : Number(value)
}

function* metricPoints(metric: OtlpMetric): Generator<MetricPoint> {
  for (const dp of metric.sum?.dataPoints ?? []) {
    const value = dp.asDouble ?? optionalNumber(dp.asInt)
    yield { type: 'sum', value, timeUnixNano: dp.timeUnixNano, attributes: dp.attributes }
  }
  for (const dp of metric.gauge?.dataPoints ?? []) {
    const value = dp.asDouble ?? optionalNumber(dp.asInt)
    yield { type: 'gauge', value, timeUnixNano: dp.timeUnixNano, attributes: dp.attributes }
  }
  for (const dp of metric.histogram?.dataPoints ?? []) {
    const value = dp.sum ?? optionalNumber(dp.count)
    yield { type: 'histogram', value, timeUnixNano: dp.timeUnixNano, attributes: dp.attributes }
  }
}

function toMetricRow(
  metric: OtlpMetric,
  point: MetricPoint,
  resource: ResourceContext,
  options: ParseOtlpOptions,
  limits: ParseLimits,
): NewOtelMetricRow {
  const dpAttrs = decodeOtlpAttributes(point.attributes, limits.maxString)
  const resAttrs = resource.attrs
  const sanitized = sanitizeAttributes(
    { ...resAttrs, ...dpAttrs },
    { captureContent: options.captureContent, maxStringChars: limits.maxString },
  )

  return {
    id: `mt_${crypto.randomUUID()}`,
    orgId: options.orgId,
    recordedAt: parseUnixNanoToMs(point.timeUnixNano, options.receivedAt),
    receivedAt: options.receivedAt,
    serviceName: resource.serviceName,
    serviceVersion: resource.serviceVersion,
    metricName: cleanBoundedString(metric.name, 256),
    metricUnit: metric.unit ? cleanBoundedString(metric.unit, 64) : null,
    metricType: point.type,
    value: point.value,
    userEmail: firstString([dpAttrs, resAttrs], ['user.email', 'user_email'], 320),
    sessionId: firstString([dpAttrs, resAttrs], ['session.id', 'session_id'], 256),
    model: firstString([dpAttrs, resAttrs], ['model', 'gen_ai.request.model'], 256),
    attributesJson: serializeBoundedAttributes(sanitized, limits.maxAttrBytes),
  }
}

function* metricsOf(
  scopes: readonly { metrics?: readonly OtlpMetric[] | null }[] | null | undefined,
): Generator<OtlpMetric> {
  for (const sm of scopes ?? []) yield* sm.metrics ?? []
}

/** Validate and normalize an OTLP/HTTP JSON `/v1/metrics` payload into D1 rows. */
export function parseOtlpMetricsRequest(
  payload: unknown,
  options: ParseOtlpOptions,
): ParsedOtlpMetrics {
  const parsed = otlpMetricsRequestSchema.parse(payload)
  const limits = resolveLimits(options)
  const metrics: NewOtelMetricRow[] = []
  let rejectedCount = 0

  for (const rm of parsed.resourceMetrics) {
    const resource = resourceContext(rm.resource?.attributes, limits.maxString)
    for (const metric of metricsOf(rm.scopeMetrics)) {
      for (const point of metricPoints(metric)) {
        if (!Number.isFinite(point.value) || metrics.length >= limits.maxBatch) {
          rejectedCount += 1
          continue
        }
        metrics.push(toMetricRow(metric, point, resource, options, limits))
      }
    }
  }

  return { metrics, rejectedCount }
}
