/**
 * Server tracing entry: one server span per request, explicit child spans for database and
 * outbound operations, W3C `traceparent` propagation to approved origins only, and a bounded
 * OTLP/HTTP JSON traces exporter. Nothing patches the global `fetch` or a database driver: the
 * App calls `startRequest`, `trace.db` and `trace.fetch` itself.
 *
 * Spans carry fixed names, a kind, a status, times and a few closed attributes (HTTP method and
 * status, database system). Never a URL, route, query text, header, payload or error message.
 */

import { minuteBudget, stringAttribute } from './otlp-export'
import {
  formatTraceparent,
  type HttpMethod,
  httpMethod,
  type IncomingContext,
  newSpanId,
  newTraceId,
  parseTraceparent,
  type SpanContext,
  TRACEPARENT_HEADER,
} from './trace-context'
import {
  browserOtlpSpan,
  httpAttributes,
  nanos,
  type OtlpSpan,
  parseBrowserSpans,
  SPAN_KIND_CLIENT,
  SPAN_KIND_SERVER,
  STATUS_ERROR,
  STATUS_UNSET,
  TraceExporter,
} from './trace-export'
import { type ResolvedOptions, resolveOptions, type TracerOptions } from './trace-options'
import { isApprovedDestination } from './trace-propagation'
import { keyedSampler } from './trace-sampling'

export type { ServiceAttribution } from './otlp-export'
export type { SpanContext } from './trace-context'
export { BROWSER_SPANS_MAX, BROWSER_SPANS_MAX_BYTES, TRACEPARENT_HEADER } from './trace-context'
export type { TraceDropReason } from './trace-export'
export type { TracerOptions } from './trace-options'

export type RequestOutcome = { status: number } | { error: unknown }

/** The request shape `trace.fetch` instruments. Streams are excluded: they need `duplex`. */
export interface TracedFetchInit {
  method?: string
  headers?: Readonly<Record<string, string>>
  body?: Exclude<BodyInit, ReadableStream> | null
  signal?: AbortSignal | null
}

export interface RequestTrace {
  /** The server span when this request is recorded; null when it is not sampled. */
  readonly context: SpanContext | null
  /** Run a database operation as a child span. Its result and exception are returned unchanged. */
  db<T>(run: () => Promise<T>): Promise<T>
  /**
   * An instrumented outbound call, not a `fetch` substitute: it accepts only an absolute URL
   * and {@link TracedFetchInit}, reads each field once and sends
   * `fetch(url, { method, headers, body, signal, redirect: 'manual' })` as a child span. A
   * redirect is returned to the caller, never followed, so trace context cannot reach another
   * origin. A caller's `traceparent` is dropped; the tracer's is set only for an approved
   * origin. Use plain `fetch` for any other request shape; it is not traced.
   */
  fetch(url: string, init?: TracedFetchInit): Promise<Response>
  /** End the server span and export the trace. Never rejects; pass it to `waitUntil`. */
  end(outcome: RequestOutcome): Promise<void>
}

export type BrowserSpanRelayResult =
  | { outcome: 'accepted'; delivery: Promise<void> }
  | {
      outcome: 'disabled' | 'unsupported_media_type' | 'too_large' | 'invalid' | 'rate_limited'
    }

export interface Tracer {
  /** Start the server span of one request, continuing a valid incoming `traceparent`. */
  startRequest(request: Request): Promise<RequestTrace>
  /**
   * Validate and relay one browser span batch. Call it only behind the App's session and origin
   * guards. Unsampled spans are accepted and discarded, so the browser never learns sampling.
   */
  relayBrowserSpans(request: Request): Promise<BrowserSpanRelayResult>
}

type ChildResult<T> = { value: T } | { error: unknown }

/** One request's server span and its children. */
class ServerRequestTrace implements RequestTrace {
  readonly context: SpanContext | null
  private readonly serverSpan: SpanContext
  private readonly parentSpanId: string | null
  private readonly sampled: boolean
  private readonly method: string
  private readonly children: OtlpSpan[] = []
  /** Children admitted so far, finished or not: the span cap counts them at their start. */
  private admitted = 0
  private ended = false

  constructor(
    private readonly exporter: TraceExporter<ResolvedOptions>,
    private readonly budget: (count: number) => boolean,
    private readonly startMs: number,
    method: string,
    traceId: string,
    incoming: IncomingContext | null,
    sampled: boolean,
  ) {
    this.serverSpan = { traceId, spanId: newSpanId() }
    this.parentSpanId = incoming?.parentSpanId ?? null
    this.sampled = sampled
    this.context = sampled ? this.serverSpan : null
    this.method = httpMethod(method)
  }

  /** Whether the trace is still open; counts a late span otherwise. */
  private open(): boolean {
    if (this.ended) this.exporter.drop('late_span')
    return !this.ended
  }

  /** Reserve one child slot under the span cap; counts a drop otherwise. */
  private admits(): boolean {
    if (!this.open()) return false
    if (this.admitted + 1 >= this.exporter.options.maxSpansPerTrace) {
      this.exporter.drop('span_limit')
      return false
    }
    this.admitted += 1
    return true
  }

  /** Time `run` as a child span when recording; otherwise run it unchanged. */
  private async child<T>(
    name: string,
    describe: (result: ChildResult<T>) => { attributes: OtlpSpan['attributes']; error: boolean },
    run: (span: SpanContext | null) => Promise<T>,
  ): Promise<T> {
    if (!(this.sampled && this.admits())) return run(null)
    const { now } = this.exporter.options
    const span: SpanContext = { traceId: this.serverSpan.traceId, spanId: newSpanId() }
    const start = now()
    const record = (result: ChildResult<T>) => {
      if (!this.open()) return
      const { attributes, error } = describe(result)
      this.children.push({
        traceId: span.traceId,
        spanId: span.spanId,
        parentSpanId: this.serverSpan.spanId,
        name,
        kind: SPAN_KIND_CLIENT,
        startTimeUnixNano: nanos(start),
        endTimeUnixNano: nanos(Math.max(start, now())),
        status: { code: error ? STATUS_ERROR : STATUS_UNSET },
        attributes,
      })
    }
    let value: T
    try {
      value = await run(span)
    } catch (error) {
      record({ error })
      throw error
    }
    record({ value })
    return value
  }

  db<T>(run: () => Promise<T>): Promise<T> {
    const attributes = [stringAttribute('db.system.name', this.exporter.options.dbSystem)]
    return this.child('db', (result) => ({ attributes, error: 'error' in result }), run)
  }

  fetch(url: string, init?: TracedFetchInit): Promise<Response> {
    const { fetch: fetchImpl, origins } = this.exporter.options
    let method: HttpMethod = '_OTHER'
    return this.child<Response>(
      'http.client',
      (result) => {
        const status = 'value' in result ? result.value.status : 0
        return { attributes: httpAttributes(method, status), error: status === 0 || status >= 400 }
      },
      async (span) => {
        // Each field is read once; the request sent is exactly the one checked.
        const { method: rawMethod, headers: rawHeaders, body, signal } = init ?? {}
        method = httpMethod(rawMethod ?? 'GET')
        const headers = new Headers(rawHeaders)
        headers.delete(TRACEPARENT_HEADER)
        if (isApprovedDestination(url, origins)) {
          headers.set(TRACEPARENT_HEADER, formatTraceparent(span ?? this.serverSpan, this.sampled))
        }
        return fetchImpl(url, { method: rawMethod, headers, body, signal, redirect: 'manual' })
      },
    )
  }

  async end(outcome: RequestOutcome): Promise<void> {
    if (this.ended) return
    this.ended = true
    if (!this.sampled) return
    const status = 'status' in outcome ? outcome.status : 500
    const server: OtlpSpan = {
      traceId: this.serverSpan.traceId,
      spanId: this.serverSpan.spanId,
      name: 'http.server',
      kind: SPAN_KIND_SERVER,
      startTimeUnixNano: nanos(this.startMs),
      endTimeUnixNano: nanos(Math.max(this.startMs, this.exporter.options.now())),
      status: { code: 'error' in outcome || status >= 500 ? STATUS_ERROR : STATUS_UNSET },
      attributes: httpAttributes(this.method, status),
    }
    if (this.parentSpanId) server.parentSpanId = this.parentSpanId
    const spans = [server, ...this.children]
    if (!this.budget(spans.length)) return this.exporter.drop('rate_limited')
    if (!this.exporter.reserve()) return
    await this.exporter.deliver(this.exporter.options.service, spans)
  }
}

export function createTracer(options: TracerOptions): Tracer {
  const resolved = resolveOptions(options)
  const exporter = new TraceExporter(resolved)
  const serverBudget = minuteBudget(resolved.spansPerMinute, resolved.now)
  const browserBudget = minuteBudget(resolved.browserSpansPerMinute, resolved.now)
  const sampler = keyedSampler(resolved.ingestKey, resolved.sampleRatio)

  return {
    async startRequest(request) {
      const startMs = resolved.now()
      const incoming = parseTraceparent(request.headers.get(TRACEPARENT_HEADER))
      const traceId = incoming?.traceId ?? newTraceId()
      const sampled = await sampler(traceId)
      return new ServerRequestTrace(
        exporter,
        serverBudget,
        startMs,
        request.method,
        traceId,
        incoming,
        sampled,
      )
    },

    async relayBrowserSpans(request) {
      const { browser, now } = resolved
      if (!browser) return { outcome: 'disabled' }
      // Place spans by the relay's arrival, before parsing and sampling work.
      const t = now()
      const parsed = await parseBrowserSpans(request)
      if (parsed.outcome !== 'parsed') return parsed
      // The quota counts every received span and overload is silent, so the answer never
      // reveals which trace ids the server samples.
      if (!browserBudget(parsed.spans.length)) {
        exporter.drop('rate_limited')
        return { outcome: 'rate_limited' }
      }
      const decisions = await Promise.all(parsed.spans.map((span) => sampler(span.traceId)))
      const sampled = parsed.spans.filter((_, index) => decisions[index])
      if (sampled.length === 0 || !exporter.reserve()) {
        return { outcome: 'accepted', delivery: Promise.resolve() }
      }
      const spans = sampled.map((span) => browserOtlpSpan(span, t))
      return { outcome: 'accepted', delivery: exporter.deliver(browser, spans) }
    },
  }
}
