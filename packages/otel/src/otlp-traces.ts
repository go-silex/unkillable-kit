import {
  asString,
  type OtlpSpan,
  type OtlpTracesRequest,
  otlpTracesRequestSchema,
  parseInt64,
} from './otlp-schemas'
import type { OtlpAnyValueInput, OtlpKeyValueInput } from './sanitize'
import {
  type NewOtelSpanRow,
  OTEL_HTTP_METHODS,
  OTEL_SPAN_KINDS,
  OTEL_SPAN_STATUS_CODES,
  type OtelHttpMethod,
  type OtelOperationCategory,
} from './trace-types'
import { DEFAULT_MAX_BATCH_RECORDS } from './types'

export { otlpTracesRequestSchema } from './otlp-schemas'

/** Traces have no content capture: no span text is ever stored. */
export interface ParseOtlpTracesOptions {
  orgId: string
  receivedAt: number
  maxBatchRecords?: number
}

export interface ParsedOtlpTraces {
  spans: NewOtelSpanRow[]
  /**
   * Spans not stored: invalid or zero identifiers, missing or reversed times, unknown kind or
   * status, or over the batch cap.
   */
  rejectedCount: number
}

const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const ZERO_ID_RE = /^0+$/
const MAX_SAFE_US = BigInt(Number.MAX_SAFE_INTEGER)

/** Operation families, in precedence order, keyed by the attribute that marks each one. */
const CATEGORY_KEYS: readonly (readonly [string, OtelOperationCategory])[] = [
  ['http.request.method', 'http'],
  ['http.method', 'http'],
  ['rpc.system', 'rpc'],
  ['rpc.system.name', 'rpc'],
  ['db.system.name', 'db'],
  ['db.system', 'db'],
  ['messaging.system', 'messaging'],
  ['gen_ai.operation.name', 'gen_ai'],
  ['gen_ai.system', 'gen_ai'],
  ['faas.trigger', 'faas'],
]
const HTTP_METHOD_KEYS = ['http.request.method', 'http.method']
const HTTP_STATUS_KEYS = ['http.response.status_code', 'http.status_code']
const READ_KEYS = new Set([
  ...CATEGORY_KEYS.map(([key]) => key),
  ...HTTP_METHOD_KEYS,
  ...HTTP_STATUS_KEYS,
])
const KNOWN_HTTP_METHODS: ReadonlySet<string> = new Set(OTEL_HTTP_METHODS)

/** A non-zero lowercase hex identifier; null when absent, malformed or all zeros. */
function hexId(raw: string | null | undefined, pattern: RegExp): string | null {
  if (typeof raw !== 'string') return null
  const id = raw.toLowerCase()
  return pattern.test(id) && !ZERO_ID_RE.test(id) ? id : null
}

/** OTLP nanoseconds to epoch microseconds; null when absent, zero, malformed or unsafe. */
function unixNanoToUs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  const str = typeof raw === 'number' ? Math.trunc(raw).toString() : raw.trim()
  if (str.length > 20 || !/^\d+$/.test(str)) return null
  const us = BigInt(str) / 1000n
  return us > 0n && us <= MAX_SAFE_US ? Number(us) : null
}

/** A proto3 enum by number or JSON name; absent is the zero value, unknown values are null. */
function enumValue<T extends string>(
  raw: string | number | null | undefined,
  values: readonly T[],
  prefix: string,
): T | null {
  if (raw === null || raw === undefined) return values[0] ?? null
  const index =
    typeof raw === 'number'
      ? raw
      : values.findIndex((value) => `${prefix}${value.toUpperCase()}` === raw)
  return Number.isInteger(index) && index >= 0 ? (values[index] ?? null) : null
}

/** First value of each structural key read by the projection; other attributes are skipped. */
function readAttributes(
  attributes: readonly OtlpKeyValueInput[] | null | undefined,
): Map<string, OtlpAnyValueInput> {
  const values = new Map<string, OtlpAnyValueInput>()
  for (const { key, value } of attributes ?? []) {
    if (value && READ_KEYS.has(key) && !values.has(key)) values.set(key, value)
  }
  return values
}

function operationCategory(attrs: Map<string, OtlpAnyValueInput>): OtelOperationCategory | null {
  for (const [key, category] of CATEGORY_KEYS) if (attrs.has(key)) return category
  return null
}

function httpMethod(attrs: Map<string, OtlpAnyValueInput>): OtelHttpMethod | null {
  for (const key of HTTP_METHOD_KEYS) {
    const method = attrs.get(key)?.stringValue
    if (typeof method === 'string') {
      return KNOWN_HTTP_METHODS.has(method) ? (method as OtelHttpMethod) : '_OTHER'
    }
  }
  return null
}

function httpStatusCode(attrs: Map<string, OtlpAnyValueInput>): number | null {
  for (const key of HTTP_STATUS_KEYS) {
    const code = parseInt64(attrs.get(key)?.intValue)
    if (code !== null) return code >= 100 && code <= 599 ? code : null
  }
  return null
}

interface ResourceFields {
  serviceName: string | null
  serviceVersion: string | null
  deploymentEnvironment: string | null
}

function resourceFields(attributes: readonly OtlpKeyValueInput[] | null | undefined) {
  const first = (keys: string[], maxChars: number) => {
    for (const key of keys) {
      const value = attributes?.find((attr) => attr.key === key)?.value?.stringValue
      const stored = asString(value, maxChars)
      if (stored) return stored
    }
    return null
  }
  return {
    serviceName: first(['service.name'], 256),
    serviceVersion: first(['service.version'], 128),
    deploymentEnvironment: first(['deployment.environment.name', 'deployment.environment'], 128),
  } satisfies ResourceFields
}

/** The stored projection of one span, or null when it would describe a misleading trace. */
function toSpanRow(
  span: OtlpSpan,
  resource: ResourceFields,
  options: ParseOtlpTracesOptions,
): NewOtelSpanRow | null {
  const traceId = hexId(span.traceId, TRACE_ID_RE)
  const spanId = hexId(span.spanId, SPAN_ID_RE)
  // An empty parent marks a root span; any other parent must be a valid id other than the span's.
  const root = !span.parentSpanId
  const parentSpanId = root ? null : hexId(span.parentSpanId, SPAN_ID_RE)
  const hasValidParent = root || (parentSpanId !== null && parentSpanId !== spanId)
  const startTimeUs = unixNanoToUs(span.startTimeUnixNano)
  const endTimeUs = unixNanoToUs(span.endTimeUnixNano)
  const kind = enumValue(span.kind, OTEL_SPAN_KINDS, 'SPAN_KIND_')
  const statusCode = enumValue(span.status?.code, OTEL_SPAN_STATUS_CODES, 'STATUS_CODE_')
  if (
    !(traceId && spanId && hasValidParent) ||
    startTimeUs === null ||
    endTimeUs === null ||
    endTimeUs < startTimeUs ||
    !kind ||
    !statusCode
  ) {
    return null
  }
  const attrs = readAttributes(span.attributes)
  return {
    id: `sp_${crypto.randomUUID()}`,
    orgId: options.orgId,
    traceId,
    spanId,
    parentSpanId,
    startTimeUs,
    endTimeUs,
    receivedAt: options.receivedAt,
    kind,
    statusCode,
    ...resource,
    operationCategory: operationCategory(attrs),
    httpMethod: httpMethod(attrs),
    httpStatusCode: httpStatusCode(attrs),
  }
}

/** Validate and normalize an OTLP/HTTP JSON `/v1/traces` payload into D1 rows. */
export function parseOtlpTracesRequest(
  payload: unknown,
  options: ParseOtlpTracesOptions,
): ParsedOtlpTraces {
  return normalizeOtlpTraces(otlpTracesRequestSchema.parse(payload), options)
}

/** Normalize validated wire or JSON spans, using the same caps for both formats. */
export function normalizeOtlpTraces(
  parsed: OtlpTracesRequest,
  options: ParseOtlpTracesOptions,
): ParsedOtlpTraces {
  const maxBatch = options.maxBatchRecords ?? DEFAULT_MAX_BATCH_RECORDS
  const spans: NewOtelSpanRow[] = []
  let rejectedCount = 0
  for (const rs of parsed.resourceSpans ?? []) {
    const records = (rs.scopeSpans ?? []).flatMap((ss) => ss.spans ?? [])
    if (records.length === 0) continue
    const resource = resourceFields(rs.resource?.attributes)
    for (const span of records) {
      const row = spans.length < maxBatch ? toSpanRow(span, resource, options) : null
      if (row) spans.push(row)
      else rejectedCount += 1
    }
  }
  return { spans, rejectedCount }
}
