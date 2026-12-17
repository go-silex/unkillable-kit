import { applySecurityHeaders } from '@kit/auth/hono'
import { AppError, createLogger, toApiErrorBody } from '@kit/core'
import { StorageError } from '@kit/storage'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { Env } from '../env'
import { reportServerException } from '../lib/observability'
import type { AppVariables } from './request-id'

const rootLog = createLogger({ service: 'example-api' })

/**
 * Map `@kit/storage` StorageError → AppError before generic toApiErrorBody.
 * Client path bugs → 400 with a safe message; IO → scrubbed 500.
 */
export function mapStorageError(err: unknown): AppError | null {
  if (!(err instanceof StorageError)) return null
  if (err.code === 'PATH_TRAVERSAL' || err.code === 'OUTSIDE_PREFIX') {
    return AppError.validation('Invalid storage path')
  }
  // IO and any future codes — never leak provider messages
  return AppError.internal()
}

/**
 * Map known Hono JSON validation faults to the safe client-error envelope.
 * The validator throws 400 for malformed/empty JSON and 415 when a required
 * JSON body has an unsupported media type. Neither is an internal fault.
 */
export function mapHttpException(err: unknown): AppError | null {
  if (!(err instanceof HTTPException)) return null
  // Other Hono statuses stay unmapped; never pass through unauthored messages.
  if (err.status === 400) {
    // Stable client-facing copy; do not forward Hono's wording.
    return AppError.validation('Invalid JSON')
  }
  if (err.status === 415) {
    return AppError.validation('Invalid JSON content type')
  }
  return null
}

export function onError(err: Error, c: Context<{ Bindings: Env; Variables: AppVariables }>) {
  const requestId = c.get('requestId') || 'req_unknown'
  const mapped = mapStorageError(err) ?? mapHttpException(err) ?? err
  const { body, status } = toApiErrorBody(mapped, requestId)
  rootLog[status >= 500 ? 'error' : 'warn']('http_request_failed', {
    requestId,
    code: body.error.code,
    status,
  })
  // Internal faults only; the original error is classified by type, never serialized.
  if (status >= 500) reportServerException(c, err)
  // Ensure security headers on thrown-error responses (middleware finally may not bind).
  applySecurityHeaders(c)
  if (status === 429) {
    const details =
      mapped instanceof AppError && mapped.details && typeof mapped.details === 'object'
        ? (mapped.details as { retryAfterSeconds?: number })
        : undefined
    const sec =
      typeof details?.retryAfterSeconds === 'number' && details.retryAfterSeconds > 0
        ? Math.floor(details.retryAfterSeconds)
        : 60
    c.header('Retry-After', String(sec))
  }
  return c.json(body, status as ContentfulStatusCode)
}
