import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { AppError } from '@kit/core'
import { BROWSER_INTAKE_MAX_BYTES, BROWSER_INTAKE_MAX_REPORTS } from '@kit/observability'
import { BROWSER_SPANS_MAX, BROWSER_SPANS_MAX_BYTES } from '@kit/observability/server-trace'
import { ErrorCode } from '@kit/types'
import * as z from 'zod'
import { afterResponse, EXCEPTION_RELAY_PATH, exceptionReporter } from '../lib/observability'
import {
  authErrorResponses,
  errorResponse,
  notFoundErrorResponse,
  rateLimitErrorResponse,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { requestTracer, SPAN_RELAY_PATH } from '../lib/tracing'
import { requireSession } from '../middleware/require-session'
import type { AppEnv } from '../types'

const acceptedSchema = z
  .object({ ok: z.literal(true), requestId: z.string() })
  .openapi('ExceptionReportsAccepted')

export const observabilityRoutes = new OpenAPIHono<AppEnv>()

// Browser sessions only: API keys are rejected, and the global origin guard requires an
// allowlisted Origin for this cookie-authenticated mutation.
observabilityRoutes.use(EXCEPTION_RELAY_PATH, requireSession)
observabilityRoutes.use(SPAN_RELAY_PATH, requireSession)

const relayExceptions = createRoute({
  method: 'post',
  path: EXCEPTION_RELAY_PATH,
  tags: ['observability'],
  summary: 'Relay browser exception reports (404 unless exception export is configured)',
  // The body is read under a byte cap by `@kit/observability/server`, not by a route validator.
  description: `JSON body \`{ "reports": [{ "errorType", "location"? }] }\`: 1–${BROWSER_INTAKE_MAX_REPORTS} reports, at most ${BROWSER_INTAKE_MAX_BYTES} bytes. \`errorType\` is a member of the closed taxonomy; \`location\` is a code identifier kept only when the server approves it. Any other field rejects the request. The server attributes service, version, environment, time and fingerprint.`,
  security: sessionOnlySecurity,
  responses: {
    202: {
      description: 'Accepted; export continues after the response',
      content: { 'application/json': { schema: acceptedSchema } },
    },
    ...validationErrorResponse,
    ...authErrorResponses,
    ...notFoundErrorResponse,
    413: errorResponse(`Body larger than ${BROWSER_INTAKE_MAX_BYTES} bytes`),
    ...rateLimitErrorResponse,
  },
})

observabilityRoutes.openapi(relayExceptions, async (c) => {
  const reporter = exceptionReporter(c.env)
  const result = reporter
    ? await reporter.relayBrowserReports(c.req.raw)
    : ({ outcome: 'disabled' } as const)
  switch (result.outcome) {
    case 'accepted':
      afterResponse(c, result.delivery)
      return c.json({ ok: true as const, requestId: c.get('requestId') }, 202)
    case 'disabled':
      throw AppError.notFound()
    case 'too_large':
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Exception report too large', 413)
    case 'rate_limited':
    case 'overloaded':
      throw AppError.rateLimited('Too many exception reports', { retryAfterSeconds: 60 })
    case 'invalid':
    case 'unsupported_media_type':
      throw AppError.validation('Invalid exception report')
  }
})

const relaySpans = createRoute({
  method: 'post',
  path: SPAN_RELAY_PATH,
  tags: ['observability'],
  summary: 'Relay browser request spans (404 unless trace export is configured)',
  // The body is read under a byte cap by `@kit/observability/server-trace`, not by a route validator.
  description: `JSON body \`{ "spans": [{ "traceId", "spanId", "method", "status", "durationMs", "ageMs" }] }\`: 1–${BROWSER_SPANS_MAX} spans, at most ${BROWSER_SPANS_MAX_BYTES} bytes. Ids are W3C hex ids, \`method\` a known HTTP method, \`status\` an HTTP status or 0, times whole milliseconds. Any other field rejects the request. The server decides sampling and attributes service, version, environment and time; unsampled spans are accepted and discarded.`,
  security: sessionOnlySecurity,
  responses: {
    202: {
      description: 'Accepted; export continues after the response',
      content: { 'application/json': { schema: acceptedSchema } },
    },
    ...validationErrorResponse,
    ...authErrorResponses,
    ...notFoundErrorResponse,
    413: errorResponse(`Body larger than ${BROWSER_SPANS_MAX_BYTES} bytes`),
    ...rateLimitErrorResponse,
  },
})

observabilityRoutes.openapi(relaySpans, async (c) => {
  const tracer = requestTracer(c.env)
  const result = tracer
    ? await tracer.relayBrowserSpans(c.req.raw)
    : ({ outcome: 'disabled' } as const)
  switch (result.outcome) {
    case 'accepted':
      afterResponse(c, result.delivery)
      return c.json({ ok: true as const, requestId: c.get('requestId') }, 202)
    case 'disabled':
      throw AppError.notFound()
    case 'too_large':
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Span batch too large', 413)
    case 'rate_limited':
    case 'overloaded':
      throw AppError.rateLimited('Too many spans', { retryAfterSeconds: 60 })
    case 'invalid':
    case 'unsupported_media_type':
      throw AppError.validation('Invalid span batch')
  }
})
