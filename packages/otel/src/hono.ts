import type { KitD1Database } from '@kit/db'
import { type Context, Hono } from 'hono'
import { ZodError } from 'zod'
import { RequestBodyError, readBoundedJson } from './http-body'
import { parseOtelBearer } from './keys'
import { parseOtlpMetricsRequest } from './otlp-metrics'
import { type ParseOtlpOptions, parseOtlpLogsRequest } from './otlp-parser'
import { insertOtelEvents, insertOtelMetrics } from './repos/ingest'
import { authenticateOtelIngestKey, getOtelOrgSettings } from './repos/keys'
import {
  type AuthenticatedIngestKey,
  DEFAULT_MAX_ATTRIBUTES_BYTES,
  DEFAULT_MAX_BATCH_RECORDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_STRING_CHARS,
  type OtlpLogsResponse,
  type OtlpMetricsResponse,
  type OtlpStatusResponse,
} from './types'

const GRPC_INVALID_ARGUMENT = 3
const GRPC_INTERNAL = 13
const GRPC_UNAUTHENTICATED = 16

type Signal = 'logs' | 'metrics'

export interface CreateOtelIngestAppOptions<
  TEnv extends Record<string, unknown> = Record<string, unknown>,
> {
  getDb: (c: Context<{ Bindings: TEnv }>) => KitD1Database
  maxBodyBytes?: number
  maxBatchRecords?: number
  maxStringChars?: number
  maxAttributesBytes?: number
  now?: () => number
}

interface Admitted {
  db: KitD1Database
  key: AuthenticatedIngestKey
  receivedAt: number
  payload: unknown
}

function statusJson(
  c: Context,
  httpStatus: 400 | 401 | 413 | 415 | 500,
  code: number,
  message: string,
): Response {
  const body: OtlpStatusResponse = { code, message }
  return c.json(body, httpStatus)
}

function isJsonContentType(header: string | undefined): boolean {
  const mime = header?.split(';', 1)[0]?.trim().toLowerCase()
  return mime === 'application/json'
}

/** Store parsed logs; null when the key lost admission before the write (nothing stored). */
async function storeLogs(
  db: KitD1Database,
  key: AuthenticatedIngestKey,
  payload: unknown,
  options: ParseOtlpOptions & { maxBatchRecords: number },
): Promise<OtlpLogsResponse | null> {
  const parsed = parseOtlpLogsRequest(payload, options)
  const stored = await insertOtelEvents(db, key, parsed.events)
  if (stored === 0 && parsed.events.length > 0) return null
  if (parsed.rejectedCount === 0) return {}
  return {
    partialSuccess: {
      rejectedLogRecords: parsed.rejectedCount,
      errorMessage: `Batch limit (${options.maxBatchRecords}) exceeded`,
    },
  }
}

/** Store parsed metric points; null when the key lost admission before the write (nothing stored). */
async function storeMetrics(
  db: KitD1Database,
  key: AuthenticatedIngestKey,
  payload: unknown,
  options: ParseOtlpOptions,
): Promise<OtlpMetricsResponse | null> {
  const parsed = parseOtlpMetricsRequest(payload, options)
  const stored = await insertOtelMetrics(db, key, parsed.metrics)
  if (stored === 0 && parsed.metrics.length > 0) return null
  if (parsed.rejectedCount === 0) return {}
  return {
    partialSuccess: {
      rejectedDataPoints: parsed.rejectedCount,
      errorMessage:
        'Some metric data points were rejected (invalid value, unsupported data or batch limit)',
    },
  }
}

/**
 * Create a mountable Hono app serving OTLP/HTTP JSON `POST /v1/logs` and `POST /v1/metrics`.
 * Authenticates exclusively with dedicated write-only `otlp_` keys (ADR-0030 D2).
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

  async function admit(c: Context<{ Bindings: TEnv }>): Promise<Admitted | Response> {
    const token = parseOtelBearer(c.req.header('authorization'))
    const db = options.getDb(c)
    const receivedAt = Math.trunc(now())
    const key = token ? await authenticateOtelIngestKey(db, token, receivedAt) : null
    if (!key) return statusJson(c, 401, GRPC_UNAUTHENTICATED, 'Unauthorized')
    if (!isJsonContentType(c.req.header('content-type'))) {
      return statusJson(c, 415, GRPC_INVALID_ARGUMENT, 'Content-Type must be application/json')
    }
    const payload = await readBoundedJson(c.req.raw, maxBodyBytes)
    return { db, key, receivedAt, payload }
  }

  async function ingest(c: Context<{ Bindings: TEnv }>, signal: Signal): Promise<Response> {
    try {
      const admitted = await admit(c)
      if (admitted instanceof Response) return admitted
      const { db, key, receivedAt, payload } = admitted
      const settings = await getOtelOrgSettings(db, key.orgId)
      const parseOptions = {
        orgId: key.orgId,
        receivedAt,
        captureContent: settings.captureContent,
        ...limits,
      }
      const body =
        signal === 'logs'
          ? await storeLogs(db, key, payload, parseOptions)
          : await storeMetrics(db, key, payload, parseOptions)
      return body === null
        ? statusJson(c, 401, GRPC_UNAUTHENTICATED, 'Unauthorized')
        : c.json(body, 200)
    } catch (err) {
      if (err instanceof RequestBodyError) {
        return statusJson(c, err.status, err.grpcCode, err.message)
      }
      if (err instanceof ZodError) {
        return statusJson(c, 400, GRPC_INVALID_ARGUMENT, `Invalid OTLP ${signal} payload`)
      }
      return statusJson(c, 500, GRPC_INTERNAL, `Failed to store OTLP ${signal}`)
    }
  }

  app.post('/v1/logs', (c) => ingest(c, 'logs'))
  app.post('/v1/metrics', (c) => ingest(c, 'metrics'))
  return app
}
