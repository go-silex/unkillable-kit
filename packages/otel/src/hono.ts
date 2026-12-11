import type { KitD1Database } from '@kit/db'
import { type Context, Hono } from 'hono'
import { ZodError } from 'zod'
import { parseOtelBearer } from './keys'
import { parseOtlpLogsRequest, parseOtlpMetricsRequest } from './otlp-parser'
import { insertOtelEvents, insertOtelMetrics } from './repos/ingest'
import { authenticateOtelIngestKey, getOtelOrgSettings } from './repos/keys'
import {
  DEFAULT_MAX_ATTRIBUTES_BYTES,
  DEFAULT_MAX_BATCH_RECORDS,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_STRING_CHARS,
  type OtlpLogsResponse,
  type OtlpMetricsResponse,
  type OtlpStatusResponse,
} from './types'

const GRPC_INVALID_ARGUMENT = 3
const GRPC_RESOURCE_EXHAUSTED = 8
const GRPC_INTERNAL = 13
const GRPC_UNAUTHENTICATED = 16

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds maximum allowed bytes')
  }
}

class InvalidUtf8Error extends Error {
  constructor() {
    super('Request body is not valid UTF-8')
  }
}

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

function statusJson<TEnv extends Record<string, unknown>>(
  c: Context<{ Bindings: TEnv }>,
  httpStatus: 400 | 401 | 413 | 415 | 500,
  code: number,
  message: string,
) {
  const body: OtlpStatusResponse = { code, message }
  return c.json(body, httpStatus)
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const clHeader = request.headers.get('content-length')
  if (clHeader !== null) {
    const declared = Number(clHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError()
    }
  }

  if (!request.body) {
    throw new SyntaxError('Empty body')
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new PayloadTooLargeError()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(combined)
  } catch {
    throw new InvalidUtf8Error()
  }

  return JSON.parse(text) as unknown
}

function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false
  const mime = header.split(';', 1)[0]?.trim().toLowerCase()
  return mime === 'application/json'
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
  const maxBatchRecords = options.maxBatchRecords ?? DEFAULT_MAX_BATCH_RECORDS
  const maxStringChars = options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS
  const maxAttributesBytes = options.maxAttributesBytes ?? DEFAULT_MAX_ATTRIBUTES_BYTES
  const now = options.now ?? (() => Date.now())

  async function authenticateAndParse(
    c: Context<{ Bindings: TEnv }>,
  ): Promise<
    | { ok: true; db: KitD1Database; orgId: string; receivedAt: number; payload: unknown }
    | { ok: false; response: Response }
  > {
    const token = parseOtelBearer(c.req.header('authorization'))
    if (!token) {
      return { ok: false, response: statusJson(c, 401, GRPC_UNAUTHENTICATED, 'Unauthorized') }
    }
    const db = options.getDb(c)
    const receivedAt = Math.trunc(now())
    const auth = await authenticateOtelIngestKey(db, token, receivedAt)
    if (!auth) {
      return { ok: false, response: statusJson(c, 401, GRPC_UNAUTHENTICATED, 'Unauthorized') }
    }
    if (!isJsonContentType(c.req.header('content-type'))) {
      return {
        ok: false,
        response: statusJson(
          c,
          415,
          GRPC_INVALID_ARGUMENT,
          'Content-Type must be application/json',
        ),
      }
    }
    try {
      const payload = await readBoundedJson(c.req.raw, maxBodyBytes)
      return { ok: true, db, orgId: auth.orgId, receivedAt, payload }
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return {
          ok: false,
          response: statusJson(c, 413, GRPC_RESOURCE_EXHAUSTED, err.message),
        }
      }
      if (err instanceof InvalidUtf8Error || err instanceof SyntaxError) {
        return {
          ok: false,
          response: statusJson(c, 400, GRPC_INVALID_ARGUMENT, 'Invalid JSON request body'),
        }
      }
      return { ok: false, response: statusJson(c, 500, GRPC_INTERNAL, 'Internal error') }
    }
  }

  app.post('/v1/logs', async (c) => {
    const prep = await authenticateAndParse(c)
    if (!prep.ok) return prep.response

    try {
      const settings = await getOtelOrgSettings(prep.db, prep.orgId)
      const parsed = parseOtlpLogsRequest(prep.payload, {
        orgId: prep.orgId,
        receivedAt: prep.receivedAt,
        captureContent: settings.captureContent,
        maxBatchRecords,
        maxStringChars,
        maxAttributesBytes,
      })
      await insertOtelEvents(prep.db, parsed.events)
      const body: OtlpLogsResponse =
        parsed.rejectedCount > 0
          ? {
              partialSuccess: {
                rejectedLogRecords: parsed.rejectedCount,
                errorMessage: `Batch limit (${maxBatchRecords}) exceeded`,
              },
            }
          : {}
      return c.json(body, 200)
    } catch (err) {
      if (err instanceof ZodError) {
        return statusJson(c, 400, GRPC_INVALID_ARGUMENT, 'Invalid OTLP logs payload')
      }
      return statusJson(c, 500, GRPC_INTERNAL, 'Failed to store OTLP logs')
    }
  })

  app.post('/v1/metrics', async (c) => {
    const prep = await authenticateAndParse(c)
    if (!prep.ok) return prep.response

    try {
      const settings = await getOtelOrgSettings(prep.db, prep.orgId)
      const parsed = parseOtlpMetricsRequest(prep.payload, {
        orgId: prep.orgId,
        receivedAt: prep.receivedAt,
        captureContent: settings.captureContent,
        maxBatchRecords,
        maxStringChars,
        maxAttributesBytes,
      })
      await insertOtelMetrics(prep.db, parsed.metrics)
      const body: OtlpMetricsResponse =
        parsed.rejectedCount > 0
          ? {
              partialSuccess: {
                rejectedDataPoints: parsed.rejectedCount,
                errorMessage: 'Some metric data points were rejected',
              },
            }
          : {}
      return c.json(body, 200)
    } catch (err) {
      if (err instanceof ZodError) {
        return statusJson(c, 400, GRPC_INVALID_ARGUMENT, 'Invalid OTLP metrics payload')
      }
      return statusJson(c, 500, GRPC_INTERNAL, 'Failed to store OTLP metrics')
    }
  })

  return app
}
