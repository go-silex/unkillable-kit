/**
 * Server entry: reports handled exceptions and relays browser reports as OTLP/HTTP JSON
 * `kit.exception` logs. The server attributes every record (service, version, environment,
 * time, fingerprint), keeps only approved locations and bounds volume, bytes, concurrency and
 * export time. Export failures are counted through `onDrop` and never reported as exceptions.
 */

import { acknowledgment } from './acknowledgment'
import {
  classifyError,
  type ErrorType,
  EXCEPTION_EVENT_NAME,
  exceptionFingerprint,
  isLocationId,
  type Runtime,
} from './index'
import { parseBrowserIntake } from './intake'
import {
  assertAttribution,
  CREDENTIAL_RE,
  LABEL_RE,
  minuteBudget,
  type ServiceAttribution,
  stringAttribute,
  validEndpoint,
} from './otlp-export'
import { isSpanId, isTraceId, type SpanContext } from './trace-context'

export type { ServiceAttribution } from './otlp-export'
export type { SpanContext } from './trace-context'

/** Options of one server capture. */
export interface CaptureOptions {
  location?: string
  /**
   * The recorded span the exception happened in, from `@kit/observability/server-trace`. The
   * record then carries its trace and span ids; malformed ids are ignored.
   */
  trace?: SpanContext | null
}

export type ExceptionDropReason =
  'rate_limited' | 'overloaded' | 'export_failed' | 'export_rejected'

export interface ExceptionReporterOptions {
  /** OTLP/HTTP JSON logs URL ending in `/v1/logs`, e.g. `https://telemetry.example.com/v1/logs`. */
  endpoint: string
  /** Server-only ingestion credential sent as a Bearer token. Never give it to a browser. */
  ingestKey: string
  /** `deployment.environment.name` of every record. */
  environment: string
  /** Attribution of server exceptions. */
  service: ServiceAttribution
  /** Attribution of relayed browser reports. Absent: the relay answers `disabled`. */
  browser?: ServiceAttribution
  /** Code locations a browser report may carry; any other location is dropped from the record. */
  browserLocations?: readonly string[]
  /** Code locations server captures may carry; any other location is dropped from the record. */
  serverLocations?: readonly string[]
  fetch?: typeof fetch
  now?: () => number
  /** Per export request. Default 3000 ms. */
  timeoutMs?: number
  /** Concurrent export requests. Default 4. */
  maxInFlight?: number
  /** Server records accepted per minute. Default 60. */
  serverReportsPerMinute?: number
  /** Browser records accepted per minute. Default 60. */
  browserReportsPerMinute?: number
  /** Called with a fixed reason when a record is not delivered. Must not throw. */
  onDrop?: (reason: ExceptionDropReason) => void
}

export type BrowserRelayResult =
  | { outcome: 'accepted'; delivery: Promise<void> }
  | {
      outcome:
        | 'disabled'
        | 'unsupported_media_type'
        | 'too_large'
        | 'invalid'
        | 'rate_limited'
        | 'overloaded'
    }

export interface ExceptionReporter {
  /** Report a handled server exception. Resolves once delivered or dropped; never rejects. */
  capture(error: unknown, options?: CaptureOptions): Promise<void>
  /**
   * Report a server failure whose exception a library handled without exposing it, such as a
   * 5xx response produced inside an authentication library. Recorded as `Opaque`.
   */
  captureOpaque(options?: CaptureOptions): Promise<void>
  /**
   * Validate and relay one browser batch. Call it only behind the App's session and origin
   * guards. `accepted` carries the export promise for `waitUntil`; it never rejects.
   */
  relayBrowserReports(request: Request): Promise<BrowserRelayResult>
}

interface ExceptionReport {
  errorType: ErrorType
  location: string | null
  trace?: SpanContext
}

const SEVERITY_ERROR = 17

/** The trace link of a server capture, kept only when both ids are well formed. */
function traceLink(trace: SpanContext | null | undefined): SpanContext | undefined {
  return trace && isTraceId(trace.traceId) && isSpanId(trace.spanId)
    ? { traceId: trace.traceId, spanId: trace.spanId }
    : undefined
}

export function createExceptionReporter(options: ExceptionReporterOptions): ExceptionReporter {
  if (!validEndpoint(options.endpoint, '/v1/logs'))
    throw new TypeError('Invalid OTLP logs endpoint')
  if (!CREDENTIAL_RE.test(options.ingestKey)) throw new TypeError('Invalid OTLP ingest key')
  if (!LABEL_RE.test(options.environment)) throw new TypeError('Invalid environment name')
  assertAttribution(options.service)
  if (options.browser) assertAttribution(options.browser)
  const browserLocations = new Set(options.browserLocations ?? [])
  const serverLocations = new Set(options.serverLocations ?? [])
  for (const location of [...browserLocations, ...serverLocations]) {
    if (!isLocationId(location)) throw new TypeError('Invalid code location identifier')
  }

  const { endpoint, ingestKey, environment, service, browser } = options
  const fetchImpl = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? 3000
  const maxInFlight = options.maxInFlight ?? 4
  const serverBudget = minuteBudget(options.serverReportsPerMinute ?? 60, now)
  const browserBudget = minuteBudget(options.browserReportsPerMinute ?? 60, now)
  let inFlight = 0

  function drop(reason: ExceptionDropReason): void {
    try {
      options.onDrop?.(reason)
    } catch {
      // A failing drop hook must not turn into another report.
    }
  }

  function approved(allowed: ReadonlySet<string>, location: unknown): string | null {
    return typeof location === 'string' && allowed.has(location) ? location : null
  }

  async function logRecord(
    resource: ServiceAttribution,
    runtime: Runtime,
    report: ExceptionReport,
  ) {
    const nanos = `${BigInt(Math.trunc(now())) * 1_000_000n}`
    const fingerprint = await exceptionFingerprint({
      serviceName: resource.serviceName,
      runtime,
      errorType: report.errorType,
      location: report.location,
    })
    const attributes = [
      stringAttribute('deployment.environment.name', environment),
      stringAttribute('error.type', report.errorType),
      stringAttribute('kit.runtime', runtime),
      stringAttribute('kit.fingerprint', fingerprint),
      { key: 'success', value: { boolValue: false } },
    ]
    if (report.location) attributes.push(stringAttribute('kit.location', report.location))
    return {
      timeUnixNano: nanos,
      observedTimeUnixNano: nanos,
      severityNumber: SEVERITY_ERROR,
      severityText: 'ERROR',
      eventName: EXCEPTION_EVENT_NAME,
      ...report.trace,
      attributes,
    }
  }

  async function captureServer(errorType: ErrorType, captureOptions?: CaptureOptions) {
    if (!reserve()) return
    if (!serverBudget(1)) {
      release()
      return drop('rate_limited')
    }
    const report: ExceptionReport = {
      errorType,
      location: approved(serverLocations, captureOptions?.location),
    }
    const trace = traceLink(captureOptions?.trace)
    if (trace) report.trace = trace
    await deliver(service, 'server', [report])
  }

  /** Reserve one export slot synchronously. `deliver` releases it, as does a refused quota. */
  function reserve(): boolean {
    if (inFlight >= maxInFlight) {
      drop('overloaded')
      return false
    }
    inFlight += 1
    return true
  }

  function release(): void {
    inFlight -= 1
  }

  async function deliver(
    resource: ServiceAttribution,
    runtime: Runtime,
    reports: readonly ExceptionReport[],
  ): Promise<void> {
    try {
      const logRecords = await Promise.all(
        reports.map((report) => logRecord(resource, runtime, report)),
      )
      const body = JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [
                stringAttribute('service.name', resource.serviceName),
                stringAttribute('service.version', resource.serviceVersion),
              ],
            },
            scopeLogs: [{ scope: { name: '@kit/observability' }, logRecords }],
          },
        ],
      })
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ingestKey}` },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const dropped = await acknowledgment(response)
      if (dropped) drop(dropped)
    } catch {
      drop('export_failed')
    } finally {
      release()
    }
  }

  return {
    capture(error, captureOptions) {
      return captureServer(classifyError(error), captureOptions)
    },

    captureOpaque(captureOptions) {
      return captureServer('Opaque', captureOptions)
    },

    async relayBrowserReports(request) {
      if (!browser) return { outcome: 'disabled' }
      const parsed = await parseBrowserIntake(request)
      if (parsed.outcome !== 'parsed') return parsed
      if (inFlight >= maxInFlight) {
        drop('overloaded')
        return { outcome: 'overloaded' }
      }
      if (!browserBudget(parsed.reports.length)) {
        drop('rate_limited')
        return { outcome: 'rate_limited' }
      }
      inFlight += 1
      const reports = parsed.reports.map((report) => ({
        errorType: report.errorType,
        location: approved(browserLocations, report.location),
      }))
      return { outcome: 'accepted', delivery: deliver(browser, 'browser', reports) }
    },
  }
}
