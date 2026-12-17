import { createLogger } from '@kit/core'
import { createTracer, type Tracer } from '@kit/observability/server-trace'
import { hasOtelIngestKeyFormat } from '@kit/otel'
import type { MiddlewareHandler } from 'hono'
import type { Env } from '../env'
import type { AppEnv } from '../types'
import { afterResponse, EXCEPTION_RELAY_PATH, serviceVersion } from './observability'
import { environmentName } from './session-env'

const log = createLogger({ service: 'example-api' })

export const SPAN_RELAY_PATH = '/api/observability/spans'

/** Share of traces recorded when `OBSERVABILITY_TRACE_SAMPLE_RATIO` is unset. */
const DEFAULT_TRACE_SAMPLE_RATIO = 0.1

let cached: { signature: string; tracer: Tracer | null } | undefined

function sampleRatio(raw: string | undefined): number {
  const value = raw?.trim() ?? ''
  if (value === '') return DEFAULT_TRACE_SAMPLE_RATIO
  return /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value) ? Number(value) : Number.NaN
}

function origins(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '')
}

/**
 * The isolate's tracer, or null when trace export is not configured. It needs its own traces
 * endpoint and reuses the exception ingest key; limits and export slots are per isolate.
 */
export function requestTracer(env: Env | undefined): Tracer | null {
  if (!env) return null
  const endpoint = env.OBSERVABILITY_OTLP_TRACES_ENDPOINT?.trim() ?? ''
  if (endpoint === '') return null
  const ingestKey = env.OBSERVABILITY_OTLP_KEY?.trim() ?? ''
  const environment = environmentName(env) ?? 'unknown'
  const version = serviceVersion(env)
  const browser = env.OBSERVABILITY_BROWSER_INTAKE === 'true'
  const signature = JSON.stringify([
    endpoint,
    ingestKey,
    environment,
    version,
    browser,
    env.OBSERVABILITY_TRACE_SAMPLE_RATIO,
    env.OBSERVABILITY_TRACE_PROPAGATE_ORIGINS,
  ])
  if (cached?.signature === signature) return cached.tracer
  let tracer: Tracer | null = null
  try {
    // Only a dedicated write-only `@kit/otel` key; an `sk_` API key never leaves the Worker.
    if (!hasOtelIngestKeyFormat(ingestKey)) throw new TypeError('Invalid OTLP ingest key')
    tracer = createTracer({
      endpoint,
      ingestKey,
      environment,
      service: { serviceName: 'example-api', serviceVersion: version },
      browser: browser ? { serviceName: 'example-web', serviceVersion: version } : undefined,
      sampleRatio: sampleRatio(env.OBSERVABILITY_TRACE_SAMPLE_RATIO),
      propagateTo: origins(env.OBSERVABILITY_TRACE_PROPAGATE_ORIGINS),
      dbSystem: 'sqlite',
      onDrop: (reason) => log.warn('trace_export_dropped', { reason }),
    })
  } catch {
    // Fail closed: a partial or invalid configuration traces nothing.
    log.warn('trace_export_config_invalid')
  }
  cached = { signature, tracer }
  return tracer
}

/**
 * Records one server span per request when tracing is configured and exposes it as
 * `c.get('trace')` for child spans. Telemetry relays are not traced, so telemetry traffic never
 * produces telemetry. The response is unchanged; export runs after it.
 */
export const requestTracing: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tracer = requestTracer(c.env)
  if (!tracer || c.req.path === SPAN_RELAY_PATH || c.req.path === EXCEPTION_RELAY_PATH) {
    return next()
  }
  const trace = await tracer.startRequest(c.req.raw)
  c.set('trace', trace)
  await next()
  afterResponse(c, trace.end({ status: c.res.status }))
}
