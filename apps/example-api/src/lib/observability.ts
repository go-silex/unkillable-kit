import { createLogger } from '@kit/core'
import { createExceptionReporter, type ExceptionReporter } from '@kit/observability/server'
import { hasOtelIngestKeyFormat } from '@kit/otel'
import type { Context } from 'hono'
import type { Env } from '../env'
import type { AppEnv } from '../types'
import { environmentName } from './session-env'

const log = createLogger({ service: 'example-api' })

/** Code locations the Example Web App may attach to explicit reports. */
const BROWSER_LOCATIONS = ['web.route-error'] as const
/** Server call sites that report without an exception object. */
const SERVER_LOCATIONS = ['api.auth'] as const

export const EXCEPTION_RELAY_PATH = '/api/observability/exceptions'

let cached: { signature: string; reporter: ExceptionReporter | null } | undefined

export function serviceVersion(env: Env): string {
  return env.CF_VERSION_METADATA?.tag || env.CF_VERSION_METADATA?.id || 'unversioned'
}

/**
 * The isolate's reporter, or null when exception export is not configured. Limits and export
 * slots are shared by every request the isolate serves with the same configuration.
 */
export function exceptionReporter(env: Env | undefined): ExceptionReporter | null {
  if (!env) return null
  const endpoint = env.OBSERVABILITY_OTLP_LOGS_ENDPOINT?.trim() ?? ''
  const ingestKey = env.OBSERVABILITY_OTLP_KEY?.trim() ?? ''
  if (endpoint === '' && ingestKey === '') return null
  const environment = environmentName(env) ?? 'unknown'
  const version = serviceVersion(env)
  const browser = env.OBSERVABILITY_BROWSER_INTAKE === 'true'
  const signature = JSON.stringify([endpoint, ingestKey, environment, version, browser])
  if (cached?.signature === signature) return cached.reporter
  let reporter: ExceptionReporter | null = null
  try {
    // Only a dedicated write-only `@kit/otel` key; an `sk_` API key never leaves the Worker.
    if (!hasOtelIngestKeyFormat(ingestKey)) throw new TypeError('Invalid OTLP ingest key')
    reporter = createExceptionReporter({
      endpoint,
      ingestKey,
      environment,
      service: { serviceName: 'example-api', serviceVersion: version },
      browser: browser ? { serviceName: 'example-web', serviceVersion: version } : undefined,
      browserLocations: BROWSER_LOCATIONS,
      serverLocations: SERVER_LOCATIONS,
      onDrop: (reason) => log.warn('exception_report_dropped', { reason }),
    })
  } catch {
    // Fail closed: a partial or invalid configuration exports nothing.
    log.warn('exception_export_config_invalid')
  }
  cached = { signature, reporter }
  return reporter
}

/** Keep a delivery alive past the response without delaying it; never throws. */
export function afterResponse(c: Context, delivery: Promise<void>): void {
  try {
    c.executionCtx.waitUntil(delivery)
  } catch {
    // No ExecutionContext outside the Workers runtime: the promise still settles on its own.
  }
}

/**
 * Report a handled server exception when export is configured. A failure of the relay request
 * itself is not reported, so telemetry traffic never produces telemetry.
 */
export function reportServerException(c: Context<AppEnv>, error: unknown): void {
  if (c.req.path === EXCEPTION_RELAY_PATH) return
  const reporter = exceptionReporter(c.env)
  // Linked to the request's server span when it is recorded; otherwise exported unlinked.
  if (reporter) afterResponse(c, reporter.capture(error, { trace: c.get('trace')?.context }))
}

/** Report a 5xx that Better Auth produced after handling the exception internally. */
export function reportAuthFailure(c: Context<AppEnv>): void {
  const reporter = exceptionReporter(c.env)
  if (reporter) {
    const trace = c.get('trace')?.context
    afterResponse(c, reporter.captureOpaque({ location: 'api.auth', trace }))
  }
}
