/** Tracer configuration: public options, validation and resolved defaults. */
import {
  assertAttribution,
  CREDENTIAL_RE,
  LABEL_RE,
  type ServiceAttribution,
  validEndpoint,
} from './otlp-export'
import type { ExportSettings, TraceDropReason } from './trace-export'
import { approvedOrigins } from './trace-propagation'

export interface TracerOptions {
  /** OTLP/HTTP JSON traces URL ending in `/v1/traces`. */
  endpoint: string
  /** Server-only ingestion credential sent as a Bearer token. Never give it to a browser. */
  ingestKey: string
  /** `deployment.environment.name` of every span. */
  environment: string
  /** Attribution of server spans. */
  service: ServiceAttribution
  /** Attribution of relayed browser spans. Absent: the span relay answers `disabled`. */
  browser?: ServiceAttribution
  /** Share of traces recorded, from 0 to 1, decided by the server from the trace id. */
  sampleRatio: number
  /**
   * Origins (`https://api.example.com`) that receive `traceparent` on `trace.fetch`. Any other
   * destination, redirect targets included, gets no trace header.
   */
  propagateTo?: readonly string[]
  /** `db.system.name` of database spans, a technical token. Default `sqlite`. */
  dbSystem?: string
  /** Spans recorded per request, server span included. Default 32. */
  maxSpansPerTrace?: number
  /** Server spans exported per minute per isolate. Default 600. */
  spansPerMinute?: number
  /** Browser spans relayed per minute per isolate. Default 120. */
  browserSpansPerMinute?: number
  /** Largest export body, in bytes. Default 65,536. */
  maxExportBytes?: number
  /** Per export request. Default 3000 ms. */
  timeoutMs?: number
  /** Concurrent export requests. Default 4. */
  maxInFlight?: number
  fetch?: typeof fetch
  now?: () => number
  /** Called with a fixed reason when spans are not delivered. Must not throw. */
  onDrop?: (reason: TraceDropReason) => void
}

const TECHNICAL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

export interface ResolvedOptions extends ExportSettings {
  endpoint: string
  ingestKey: string
  environment: string
  service: ServiceAttribution
  browser: ServiceAttribution | undefined
  sampleRatio: number
  dbSystem: string
  origins: ReadonlySet<string>
  fetch: typeof fetch
  now: () => number
  maxSpansPerTrace: number
  maxExportBytes: number
  timeoutMs: number
  maxInFlight: number
  spansPerMinute: number
  browserSpansPerMinute: number
  onDrop: ((reason: TraceDropReason) => void) | undefined
}

/** Throws a `TypeError` that never contains the key on any invalid setting. */
function assertTracerOptions(options: TracerOptions, dbSystem: string): void {
  if (!validEndpoint(options.endpoint, '/v1/traces')) {
    throw new TypeError('Invalid OTLP traces endpoint')
  }
  if (!CREDENTIAL_RE.test(options.ingestKey)) throw new TypeError('Invalid OTLP ingest key')
  if (!LABEL_RE.test(options.environment)) throw new TypeError('Invalid environment name')
  assertAttribution(options.service)
  if (options.browser) assertAttribution(options.browser)
  if (!(options.sampleRatio >= 0 && options.sampleRatio <= 1)) {
    throw new TypeError('Invalid sample ratio')
  }
  if (!TECHNICAL_TOKEN_RE.test(dbSystem)) throw new TypeError('Invalid database system')
}

export function resolveOptions(options: TracerOptions): ResolvedOptions {
  const dbSystem = options.dbSystem ?? 'sqlite'
  assertTracerOptions(options, dbSystem)
  return {
    endpoint: options.endpoint,
    ingestKey: options.ingestKey,
    environment: options.environment,
    service: options.service,
    browser: options.browser,
    sampleRatio: options.sampleRatio,
    dbSystem,
    origins: approvedOrigins(options.propagateTo ?? []),
    fetch: options.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    now: options.now ?? Date.now,
    maxSpansPerTrace: Math.max(1, options.maxSpansPerTrace ?? 32),
    maxExportBytes: options.maxExportBytes ?? 65_536,
    timeoutMs: options.timeoutMs ?? 3000,
    maxInFlight: options.maxInFlight ?? 4,
    spansPerMinute: options.spansPerMinute ?? 600,
    browserSpansPerMinute: options.browserSpansPerMinute ?? 120,
    onDrop: options.onDrop,
  }
}
