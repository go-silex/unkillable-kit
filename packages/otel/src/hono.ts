import type { KitD1Database } from '@kit/db'
import { type Context, Hono } from 'hono'
import { ZodError } from 'zod'
import { RequestBodyError, readBoundedBody, readBoundedJson } from './http-body'
import { parseOtelBearer } from './keys'
import { type LossesApplied, trackLosses } from './loss-tracking'
import { normalizeOtlpMetrics, type ParsedOtlpMetrics } from './otlp-metrics'
import { type ParsedOtlpLogs, type ParseOtlpOptions, parseOtlpLogsRequest } from './otlp-parser'
import {
  parseProtobufLogsRequest,
  parseProtobufMetricsRequest,
  parseProtobufTracesRequest,
} from './otlp-protobuf'
import { encodeProtobufExportResponse, encodeProtobufStatus } from './otlp-protobuf-response'
import { otlpMetricsRequestSchema } from './otlp-schemas'
import { type ParsedOtlpTraces, parseOtlpTracesRequest } from './otlp-traces'
import { InvalidProtobufError } from './protobuf-wire'
import { insertOtelEvents, insertOtelMetrics } from './repos/ingest'
import {
  findOtelIngestKey,
  getOtelOrgSettings,
  type MatchedOtelIngestKey,
  recordOtelIngestKeyUsage,
} from './repos/keys'
import { insertOtelSpans } from './repos/traces'
import { type OtelIngestSelection, partialMessage, SelectionError, selector } from './selection'
import type { OtlpTracesResponse } from './trace-types'
import {
  type AuthenticatedIngestKey,
  DEFAULT_MAX_ATTRIBUTES_BYTES,
  DEFAULT_MAX_BATCH_RECORDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_STRING_CHARS,
  type NewOtelMetricRow,
  type OtlpLogsResponse,
  type OtlpMetricsResponse,
  type OtlpStatusResponse,
} from './types'

export type { OtelIngestSelection } from './selection'

const GRPC_INVALID_ARGUMENT = 3
const GRPC_INTERNAL = 13
const GRPC_UNAUTHENTICATED = 16
const PROTOBUF_CONTENT_TYPE = 'application/x-protobuf'

type Signal = 'logs' | 'metrics' | 'traces'
type ExportResponse = OtlpLogsResponse | OtlpMetricsResponse | OtlpTracesResponse
type IngestPayload =
  { protobuf: true; body: Uint8Array | null } | { protobuf: false; body: unknown }

export interface CreateOtelIngestAppOptions<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
> {
  getDb: (c: Context<{ Bindings: TEnv }>) => KitD1Database
  maxBodyBytes?: number
  maxBatchRecords?: number
  maxStringChars?: number
  maxAttributesBytes?: number
  /**
   * Serve `POST /v1/traces` (default false). Requires the `otel_traces` schema set; without it
   * the route is not mounted and logs and metrics never touch span storage.
   */
  traces?: boolean
  /**
   * Opt-in selection of the log records and metric points to store (default: store all). Never
   * applies to traces. Excluded records count in the OTLP `partialSuccess` rejection count.
   */
  select?: OtelIngestSelection
  now?: () => number
}

function protobufResponse(bytes: Uint8Array<ArrayBuffer>, status: number): Response {
  return new Response(bytes, { status, headers: { 'content-type': PROTOBUF_CONTENT_TYPE } })
}

function statusResponse(
  c: Context,
  protobuf: boolean,
  httpStatus: 400 | 401 | 413 | 415 | 500,
  code: number,
  message: string,
): Response {
  if (protobuf) return protobufResponse(encodeProtobufStatus(code, message), httpStatus)
  const body: OtlpStatusResponse = { code, message }
  return c.json(body, httpStatus)
}

function ingestFailure(c: Context, protobuf: boolean, signal: Signal, err: unknown): Response {
  if (err instanceof RequestBodyError) {
    return statusResponse(c, protobuf, err.status, err.grpcCode, err.message)
  }
  if (err instanceof SelectionError) {
    return statusResponse(c, protobuf, 500, GRPC_INTERNAL, `Failed to select OTLP ${signal}`)
  }
  if (err instanceof ZodError || err instanceof InvalidProtobufError) {
    return statusResponse(c, protobuf, 400, GRPC_INVALID_ARGUMENT, `Invalid OTLP ${signal} payload`)
  }
  return statusResponse(c, protobuf, 500, GRPC_INTERNAL, `Failed to store OTLP ${signal}`)
}

function rejectedCount(partial: NonNullable<ExportResponse['partialSuccess']>): number {
  if ('rejectedLogRecords' in partial) return partial.rejectedLogRecords
  return 'rejectedSpans' in partial ? partial.rejectedSpans : partial.rejectedDataPoints
}

function ingestResponse(c: Context, protobuf: boolean, body: ExportResponse): Response {
  if (!protobuf) return c.json(body, 200)
  const partial = body.partialSuccess
  return protobufResponse(
    encodeProtobufExportResponse(
      partial && { rejected: rejectedCount(partial), message: partial.errorMessage },
    ),
    200,
  )
}

/** Store parsed logs; null when the key lost admission before the write (nothing stored). */
async function storeLogs(
  db: KitD1Database,
  key: AuthenticatedIngestKey,
  parsed: ParsedOtlpLogs,
  excluded: number,
  maxBatchRecords: number,
): Promise<OtlpLogsResponse | null> {
  const stored = await insertOtelEvents(db, key, parsed.events)
  if (stored === 0 && parsed.events.length > 0) return null
  if (parsed.rejectedCount + excluded === 0) return {}
  const overCap = parsed.rejectedCount > 0 ? `Batch limit (${maxBatchRecords}) exceeded` : null
  return {
    partialSuccess: {
      rejectedLogRecords: parsed.rejectedCount + excluded,
      errorMessage: partialMessage(overCap, excluded, 'log records'),
    },
  }
}

/**
 * Store parsed metric points; once the `otel_metric_losses` set is applied, as tracked points
 * with the markers of rejected ones. Null when the key lost admission before the write.
 */
async function storeMetrics(
  db: KitD1Database,
  key: AuthenticatedIngestKey,
  parsed: ParsedOtlpMetrics,
  receivedAt: number,
  lossesApplied: LossesApplied,
  excluded: number,
): Promise<OtlpMetricsResponse | null> {
  const lossy = parsed.losses.length > 0
  const losses = (await lossesApplied(db, receivedAt, lossy))
    ? { markers: parsed.losses, receivedAt }
    : undefined
  const stored = await insertOtelMetrics(db, key, parsed.metrics, losses)
  if (stored === 0 && parsed.metrics.length > 0) return null
  if (parsed.rejectedCount === 0) return {}
  // `rejectedCount` already holds the excluded points, recorded as losses like rejected ones.
  const invalid =
    parsed.rejectedCount > excluded
      ? 'Some metric data points were rejected (invalid value, unsupported data or batch limit)'
      : null
  return {
    partialSuccess: {
      rejectedDataPoints: parsed.rejectedCount,
      errorMessage: partialMessage(invalid, excluded, 'data points'),
    },
  }
}

/** Store parsed spans; null when the key lost admission before the write (nothing stored). */
async function storeTraces(
  db: KitD1Database,
  key: MatchedOtelIngestKey,
  parsed: ParsedOtlpTraces,
  receivedAt: number,
): Promise<OtlpTracesResponse | null> {
  if (!(await insertOtelSpans(db, key, parsed.spans, receivedAt))) return null
  if (parsed.rejectedCount === 0) return {}
  return {
    partialSuccess: {
      rejectedSpans: parsed.rejectedCount,
      errorMessage:
        'Some spans were rejected (invalid identifiers or times, unsupported kind or status, or batch limit)',
    },
  }
}

function parseSignal(
  signal: Signal,
  payload: IngestPayload,
  options: ParseOtlpOptions,
  keepPoint: ((row: NewOtelMetricRow) => boolean) | undefined,
): ParsedOtlpLogs | ParsedOtlpMetrics | ParsedOtlpTraces {
  if (signal === 'traces') {
    return payload.protobuf
      ? parseProtobufTracesRequest(payload.body, options)
      : parseOtlpTracesRequest(payload.body, options)
  }
  if (signal === 'logs') {
    return payload.protobuf
      ? parseProtobufLogsRequest(payload.body, options)
      : parseOtlpLogsRequest(payload.body, options)
  }
  return payload.protobuf
    ? parseProtobufMetricsRequest(payload.body, options, keepPoint)
    : normalizeOtlpMetrics(otlpMetricsRequestSchema.parse(payload.body), options, keepPoint)
}

async function storeSignal(
  db: KitD1Database,
  key: MatchedOtelIngestKey,
  signal: Signal,
  payload: IngestPayload,
  options: ParseOtlpOptions & { maxBatchRecords: number },
  { lossesApplied, select }: { lossesApplied: LossesApplied; select?: OtelIngestSelection },
): Promise<ExportResponse | null> {
  // Points are selected inside normalization, after the batch cap counted them, so that an
  // excluded point keeps its slot and is recorded as a loss (D7) like a rejected one.
  const points = signal === 'metrics' && select?.metrics ? selector(select.metrics) : undefined
  const parsed = parseSignal(signal, payload, options, points?.keep)
  // Spans record key usage inside their admitted write batch.
  if ('spans' in parsed) return storeTraces(db, key, parsed, options.receivedAt)
  // Logs are selected after the batch cap, before any write: a failing selection writes nothing.
  const records = 'events' in parsed && select?.logs ? selector(select.logs) : undefined
  if (records && 'events' in parsed) parsed.events = parsed.events.filter(records.keep)
  // A malformed or oversized protobuf request must not write even key usage.
  if (payload.protobuf) await recordOtelIngestKeyUsage(db, key, options.receivedAt)
  return 'events' in parsed
    ? storeLogs(db, key, parsed, records?.excluded ?? 0, options.maxBatchRecords)
    : storeMetrics(db, key, parsed, options.receivedAt, lossesApplied, points?.excluded ?? 0)
}

/** JSON logs and metrics record key usage on authentication; spans record it with their write. */
function recordsUsageOnAuth(signal: Signal, protobuf: boolean): boolean {
  return !protobuf && signal !== 'traces'
}

/** Spans never store content, so traces skip the Organization settings read. */
async function readCaptureContent(db: KitD1Database, signal: Signal, orgId: string) {
  return signal !== 'traces' && (await getOtelOrgSettings(db, orgId)).captureContent
}

/**
 * Create a mountable Hono app serving OTLP/HTTP `POST /v1/logs` and `POST /v1/metrics`, plus
 * `POST /v1/traces` when `traces` is set. Authenticates exclusively with dedicated write-only
 * `otlp_` keys (ADR-0030 D2).
 */
export function createOtelIngestApp<TEnv extends Record<string, unknown> = Record<string, unknown>>(
  options: CreateOtelIngestAppOptions<TEnv>,
): Hono<{ Bindings: TEnv }> {
  const app = new Hono<{ Bindings: TEnv }>()
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const limits = {
    maxBatchRecords: options.maxBatchRecords ?? DEFAULT_MAX_BATCH_RECORDS,
    maxStringChars: options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS,
    maxAttributesBytes: options.maxAttributesBytes ?? DEFAULT_MAX_ATTRIBUTES_BYTES,
  }
  const now = options.now ?? (() => Date.now())
  const lossesApplied = trackLosses()

  async function ingest(c: Context<{ Bindings: TEnv }>, signal: Signal): Promise<Response> {
    const mime = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const protobuf = mime === PROTOBUF_CONTENT_TYPE
    try {
      const token = parseOtelBearer(c.req.header('authorization'))
      const db = options.getDb(c)
      const receivedAt = Math.trunc(now())
      const key = token ? await findOtelIngestKey(db, token) : null
      if (!key) return statusResponse(c, protobuf, 401, GRPC_UNAUTHENTICATED, 'Unauthorized')
      if (recordsUsageOnAuth(signal, protobuf)) await recordOtelIngestKeyUsage(db, key, receivedAt)
      if (!protobuf && mime !== 'application/json') {
        return statusResponse(
          c,
          false,
          415,
          GRPC_INVALID_ARGUMENT,
          `Content-Type must be application/json or ${PROTOBUF_CONTENT_TYPE}`,
        )
      }
      const payload: IngestPayload = protobuf
        ? { protobuf: true, body: await readBoundedBody(c.req.raw, maxBodyBytes) }
        : { protobuf: false, body: await readBoundedJson(c.req.raw, maxBodyBytes) }
      const captureContent = await readCaptureContent(db, signal, key.orgId)
      const parseOptions = { orgId: key.orgId, receivedAt, captureContent, ...limits }
      const store = { lossesApplied, select: options.select }
      const body = await storeSignal(db, key, signal, payload, parseOptions, store)
      return body === null
        ? statusResponse(c, protobuf, 401, GRPC_UNAUTHENTICATED, 'Unauthorized')
        : ingestResponse(c, protobuf, body)
    } catch (err) {
      return ingestFailure(c, protobuf, signal, err)
    }
  }

  app.post('/v1/logs', (c) => ingest(c, 'logs'))
  app.post('/v1/metrics', (c) => ingest(c, 'metrics'))
  if (options.traces) app.post('/v1/traces', (c) => ingest(c, 'traces'))
  return app
}
