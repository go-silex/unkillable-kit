/**
 * Server entry: reports handled exceptions and relays browser reports as OTLP/HTTP JSON
 * `kit.exception` logs. The server attributes every record (service, version, environment,
 * time, fingerprint), keeps only approved locations and bounds volume, bytes, concurrency and
 * export time. Export failures are counted through `onDrop` and never reported as exceptions.
 */
import {
  classifyError,
  type ErrorType,
  EXCEPTION_EVENT_NAME,
  exceptionFingerprint,
  isLocationId,
  type Runtime,
} from './index'
import { parseBrowserIntake, readBoundedText } from './intake'

export interface ServiceAttribution {
  serviceName: string
  serviceVersion: string
}

export type ExceptionDropReason =
  | 'rate_limited'
  | 'overloaded'
  | 'export_failed'
  | 'export_rejected'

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
  capture(error: unknown, options?: { location?: string }): Promise<void>
  /**
   * Report a server failure whose exception a library handled without exposing it, such as a
   * 5xx response produced inside an authentication library. Recorded as `Opaque`.
   */
  captureOpaque(options?: { location?: string }): Promise<void>
  /**
   * Validate and relay one browser batch. Call it only behind the App's session and origin
   * guards. `accepted` carries the export promise for `waitUntil`; it never rejects.
   */
  relayBrowserReports(request: Request): Promise<BrowserRelayResult>
}

interface ExceptionReport {
  errorType: ErrorType
  location: string | null
}

const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const LABEL_RE = /^[\x21-\x7e]{1,128}$/
const CREDENTIAL_RE = /^[\x21-\x7e]{16,256}$/
const LOOPBACK_HOSTS: Record<string, true> = { localhost: true, '127.0.0.1': true, '[::1]': true }
const SEVERITY_ERROR = 17
const WINDOW_MS = 60_000
const EXPORT_RESPONSE_MAX_BYTES = 4096

function assertAttribution(value: ServiceAttribution): void {
  if (!(SERVICE_NAME_RE.test(value.serviceName) && LABEL_RE.test(value.serviceVersion))) {
    throw new TypeError('Invalid service attribution')
  }
}

function validEndpoint(raw: string): boolean {
  if (!URL.canParse(raw)) return false
  const url = new URL(raw)
  if (url.username || url.password || url.hash || !url.pathname.endsWith('/v1/logs')) return false
  return (
    url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS[url.hostname] === true)
  )
}

/** Fixed one-minute window shared by the isolate. */
function minuteBudget(limit: number, now: () => number): (count: number) => boolean {
  let start = Number.NEGATIVE_INFINITY
  let used = 0
  return (count) => {
    const t = now()
    if (t - start >= WINDOW_MS) {
      start = t
      used = 0
    }
    if (used + count > limit) return false
    used += count
    return true
  }
}

function stringAttribute(key: string, value: string) {
  return { key, value: { stringValue: value } }
}

export function createExceptionReporter(options: ExceptionReporterOptions): ExceptionReporter {
  if (!validEndpoint(options.endpoint)) throw new TypeError('Invalid OTLP logs endpoint')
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

  /** Records the receiver reported as rejected in an otherwise successful response. */
  async function rejectedRecords(response: Response): Promise<number> {
    try {
      const text = await readBoundedText(response, EXPORT_RESPONSE_MAX_BYTES)
      if (!text) return 0
      const partial: unknown = JSON.parse(text)?.partialSuccess
      if (partial === null || typeof partial !== 'object') return 0
      return Number((partial as { rejectedLogRecords?: unknown }).rejectedLogRecords) || 0
    } catch {
      return 0
    }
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
      attributes,
    }
  }

  async function captureServer(errorType: ErrorType, location: unknown): Promise<void> {
    if (!serverBudget(1)) return drop('rate_limited')
    if (!reserve()) return
    await deliver(service, 'server', [{ errorType, location: approved(serverLocations, location) }])
  }

  /** Reserve one export slot synchronously; `deliver` releases it. */
  function reserve(): boolean {
    if (inFlight >= maxInFlight) {
      drop('overloaded')
      return false
    }
    inFlight += 1
    return true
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
      if (!response.ok) {
        await response.body?.cancel()
        drop('export_failed')
      } else if ((await rejectedRecords(response)) > 0) {
        drop('export_rejected')
      }
    } catch {
      drop('export_failed')
    } finally {
      inFlight -= 1
    }
  }

  return {
    capture(error, captureOptions) {
      return captureServer(classifyError(error), captureOptions?.location)
    },

    captureOpaque(captureOptions) {
      return captureServer('Opaque', captureOptions?.location)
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
