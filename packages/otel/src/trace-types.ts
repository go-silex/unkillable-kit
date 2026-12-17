import type { ListPage } from '@kit/types'

export const OTEL_SPAN_KINDS = [
  'unspecified',
  'internal',
  'server',
  'client',
  'producer',
  'consumer',
] as const

/** OTLP `SpanKind`, indexed by its wire number. */
export type OtelSpanKind = (typeof OTEL_SPAN_KINDS)[number]

/** OTLP `Status.StatusCode`, indexed by its wire number. */
export const OTEL_SPAN_STATUS_CODES = ['unset', 'ok', 'error'] as const

export type OtelSpanStatusCode = (typeof OTEL_SPAN_STATUS_CODES)[number]

/** Closed operation families inferred from semantic-convention attribute keys, never values. */
export const OTEL_OPERATION_CATEGORIES = [
  'http',
  'rpc',
  'db',
  'messaging',
  'gen_ai',
  'faas',
] as const

export type OtelOperationCategory = (typeof OTEL_OPERATION_CATEGORIES)[number]

/** Known HTTP methods; any other method is stored as `_OTHER`, as semantic conventions do. */
export const OTEL_HTTP_METHODS = [
  'CONNECT',
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
  'QUERY',
  'TRACE',
  '_OTHER',
] as const

export type OtelHttpMethod = (typeof OTEL_HTTP_METHODS)[number]

/** Default and maximum spans returned by one trace lookup. */
export const DEFAULT_TRACE_SPANS = 500
export const MAX_TRACE_SPANS = 1000

/**
 * One stored span: a structural projection without names, messages, attributes or events.
 * Times are epoch microseconds, exact for OTLP nanosecond timestamps truncated to the microsecond.
 */
export interface NewOtelSpanRow {
  id: string
  orgId: string
  /** 32 lowercase hex characters, never all zeros. */
  traceId: string
  /** 16 lowercase hex characters, never all zeros. */
  spanId: string
  /** Null for a root span. */
  parentSpanId: string | null
  startTimeUs: number
  endTimeUs: number
  receivedAt: number
  kind: OtelSpanKind
  statusCode: OtelSpanStatusCode
  serviceName: string | null
  /** The release: resource `service.version`. */
  serviceVersion: string | null
  /** Resource `deployment.environment.name` (or legacy `deployment.environment`). */
  deploymentEnvironment: string | null
  operationCategory: OtelOperationCategory | null
  httpMethod: OtelHttpMethod | null
  httpStatusCode: number | null
}

export type OtelSpanRecord = NewOtelSpanRow

export interface GetOtelTraceQuery {
  orgId: string
  traceId: string
  /** Spans returned, ordered by start time (default 500, at most 1000). */
  limit?: number
}

export interface OtelTrace {
  orgId: string
  traceId: string
  /** Empty when the Organization stores no span of this trace. */
  spans: OtelSpanRecord[]
  /** True when the trace holds more spans than `limit`. */
  truncated: boolean
}

export interface ListOtelSpansQuery {
  orgId: string
  /** Inclusive bounds on span start, in epoch milliseconds. */
  fromMs?: number
  toMs?: number
  serviceName?: string
  deploymentEnvironment?: string
  statusCode?: OtelSpanStatusCode
  /** Only spans without a parent. */
  rootOnly?: boolean
  limit?: number
  cursor?: string
}

export type OtelSpansPage = ListPage<OtelSpanRecord>

export interface OtelTracesPurgeResult {
  deletedSpans: number
  /** True when `limit` spans were deleted; call again to continue. */
  hasMore: boolean
}

export interface OtlpTracesResponse {
  partialSuccess?: {
    rejectedSpans: number
    errorMessage: string
  }
}
