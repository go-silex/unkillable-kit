import { asString } from './otlp-schemas'
import {
  type OtlpSpan,
  type OtlpTracesRequest,
  otlpTracesRequestSchema,
  type SpanAnyValueInput,
  type SpanKeyValueInput,
} from './otlp-trace-schemas'
import {
  type NewOtelSpanRow,
  OTEL_HTTP_METHODS,
  OTEL_SPAN_KINDS,
  OTEL_SPAN_STATUS_CODES,
  type OtelHttpMethod,
  type OtelOperationCategory,
} from './trace-types'
import { DEFAULT_MAX_BATCH_RECORDS } from './types'

export { otlpTracesRequestSchema } from './otlp-trace-schemas'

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
const TECHNICAL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/
const SDK_DEFAULT_SERVICE_RE = /^unknown_service:[A-Za-z0-9._+-]+$/
/** Longest quoted integer spelling decoded; longer strings are dropped without scanning. */
const MAX_INTEGER_SPELLING = 32
/** A ProtoJSON number spelling: no whitespace; digit runs separated by `.` or the exponent mark. */
const PROTOJSON_NUMBER_RE = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/
/** Largest power of ten a safe integer can carry. */
const MAX_SAFE_SCALE = 15
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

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

/** OTLP nanoseconds; null when absent, zero, malformed or beyond safe epoch microseconds. */
function unixNano(raw: string | number | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null
  const str = typeof raw === 'number' ? Math.trunc(raw).toString() : raw.trim()
  if (str.length > 20 || !/^\d+$/.test(str)) return null
  const ns = BigInt(str)
  const us = ns / 1000n
  return us > 0n && us <= MAX_SAFE_BIGINT ? ns : null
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
  attributes: readonly SpanKeyValueInput[] | null | undefined,
): Map<string, SpanAnyValueInput> {
  const values = new Map<string, SpanAnyValueInput>()
  for (const { key, value } of attributes ?? []) {
    if (value && READ_KEYS.has(key) && !values.has(key)) values.set(key, value)
  }
  return values
}

function operationCategory(attrs: Map<string, SpanAnyValueInput>): OtelOperationCategory | null {
  for (const [key, category] of CATEGORY_KEYS) if (attrs.has(key)) return category
  return null
}

function httpMethod(attrs: Map<string, SpanAnyValueInput>): OtelHttpMethod | null {
  for (const key of HTTP_METHOD_KEYS) {
    const method = attrs.get(key)?.stringValue
    if (typeof method === 'string') {
      return KNOWN_HTTP_METHODS.has(method) ? (method as OtelHttpMethod) : '_OTHER'
    }
  }
  return null
}

/**
 * A ProtoJSON integer: a safe-integer JSON number, or a bounded whitespace-free numeric string
 * (fraction and exponent of any width) whose exact value is a safe integer, as protobuf would
 * decode it; null for any other spelling. Strings are decided by their normalized value
 * (significant digits and power of ten), never by doubles or by how they are padded.
 */
function protoJsonInteger(raw: string | number | null | undefined): number | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : null
  if (typeof raw !== 'string' || raw.length > MAX_INTEGER_SPELLING) return null
  const match = PROTOJSON_NUMBER_RE.exec(raw)
  if (!match) return null
  const [, sign = '', whole = '', fraction = '', exponent = '0'] = match
  const digits = (whole + fraction).replace(/^0+/, '')
  if (digits === '') return 0
  const significant = digits.replace(/0+$/, '')
  // Power of ten applied to the significant digits; negative means a non-zero fraction.
  const scale = Number(exponent) - fraction.length + (digits.length - significant.length)
  if (scale < 0 || scale > MAX_SAFE_SCALE) return null
  const value = BigInt(significant) * 10n ** BigInt(scale)
  if (value > MAX_SAFE_BIGINT) return null
  return Number(sign === '-' ? -value : value)
}

function httpStatusCode(attrs: Map<string, SpanAnyValueInput>): number | null {
  for (const key of HTTP_STATUS_KEYS) {
    const code = protoJsonInteger(attrs.get(key)?.intValue)
    if (code !== null) return code >= 100 && code <= 599 ? code : null
  }
  return null
}

interface ResourceFields {
  serviceName: string | null
  serviceVersion: string | null
  deploymentEnvironment: string | null
}

/** A plain technical token: letters, digits, `.`, `_`, `+`, `-`; never a URL, path or address. */
function isTechnicalToken(value: string): boolean {
  return TECHNICAL_TOKEN_RE.test(value)
}

/**
 * A service name token, or the SDK default `unknown_service:<executable>`, whose executable
 * basename may start with `_` or `.`; never a path, URL or address.
 */
function isServiceName(value: string): boolean {
  return isTechnicalToken(value) || SDK_DEFAULT_SERVICE_RE.test(value)
}

/**
 * A resource value kept only when it is a technical token that fits unredacted; anything else
 * (spaces, separators, URLs, addresses) is stored as unknown.
 */
function resourceFields(attributes: readonly SpanKeyValueInput[] | null | undefined) {
  const first = (keys: string[], maxChars: number, accepts = isTechnicalToken) => {
    for (const key of keys) {
      const value = attributes?.find((attr) => attr.key === key)?.value?.stringValue
      if (typeof value === 'string' && asString(value, maxChars) === value) {
        return accepts(value) ? value : null
      }
    }
    return null
  }
  return {
    serviceName: first(['service.name'], 256, isServiceName),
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
  // Nanoseconds are compared before projection, so a reversal inside one microsecond is caught.
  const startNs = unixNano(span.startTimeUnixNano)
  const endNs = unixNano(span.endTimeUnixNano)
  const kind = enumValue(span.kind, OTEL_SPAN_KINDS, 'SPAN_KIND_')
  const statusCode = enumValue(span.status?.code, OTEL_SPAN_STATUS_CODES, 'STATUS_CODE_')
  if (
    !(traceId && spanId && hasValidParent) ||
    startNs === null ||
    endNs === null ||
    endNs < startNs ||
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
    startTimeUs: Number(startNs / 1000n),
    endTimeUs: Number(endNs / 1000n),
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
