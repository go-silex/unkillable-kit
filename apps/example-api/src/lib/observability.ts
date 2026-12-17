import { createLogger } from '@kit/core'
import { createExceptionReporter, type ExceptionReporter } from '@kit/observability/server'
import type { Context } from 'hono'
import type { Env } from '../env'
import type { AppEnv } from '../types'
import { environmentName } from './session-env'

const log = createLogger({ service: 'example-api' })

/** Code locations the Example Web App may attach to explicit reports. */
const APPROVED_EXCEPTION_LOCATIONS = ['web.route-error'] as const

let cached: { signature: string; reporter: ExceptionReporter | null } | undefined

function serviceVersion(env: Env): string {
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
    reporter = createExceptionReporter({
      endpoint,
      ingestKey,
      environment,
      service: { serviceName: 'example-api', serviceVersion: version },
      browser: browser ? { serviceName: 'example-web', serviceVersion: version } : undefined,
      locations: APPROVED_EXCEPTION_LOCATIONS,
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

/** Report a handled server exception when export is configured. */
export function reportServerException(c: Context<AppEnv>, error: unknown): void {
  const reporter = exceptionReporter(c.env)
  if (reporter) afterResponse(c, reporter.capture(error))
}
