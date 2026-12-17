/**
 * Browser tracing entry: instrumentation for Kit-owned request builders such as the
 * `@kit/api-client` `trace` option. It does not wrap `fetch`. `start` describes one request
 * the caller is about to build; for an approved origin whose redirect mode is `manual` or
 * `error` it returns a fresh `traceparent` and an `end` callback, and relays
 * `{ traceId, spanId, method, status, durationMs, ageMs }` batches to the App's span relay.
 * It never patches the global `fetch`, never reads URLs, headers or bodies into a span, sends no
 * baggage and holds no ingestion key. The server decides sampling and attribution.
 */
import {
  BROWSER_SPANS_MAX,
  type BrowserSpan,
  formatTraceparent,
  httpMethod,
  MAX_BROWSER_SPAN_AGE_MS,
  MAX_BROWSER_SPAN_DURATION_MS,
  newSpanId,
  newTraceId,
} from './trace-context'
import { isApprovedDestination } from './trace-propagation'

export { TRACEPARENT_HEADER } from './trace-context'

/** The request a Kit-owned builder is about to send, as it will send it. */
export interface TracedRequest {
  url: string
  method: string
  /** `RequestRedirect`, kept as a string so Worker and DOM typings agree. */
  redirect: string
  /** `RequestMode`, or undefined for the default. */
  mode: string | undefined
}

/** One traced request: the header value to set, and the callback that records its outcome. */
export interface TracedRequestSpan {
  readonly traceparent: string
  /** Record the response status, or a rejection. Later calls are ignored. */
  end(outcome: { status: number } | { error: unknown }): void
}

export interface BrowserTracerOptions {
  /**
   * Posts one JSON batch to the App's span relay and resolves with the HTTP status. It must not
   * be traced and should abort on `signal`. A rejection counts as a failed delivery.
   */
  send: (body: string, signal: AbortSignal, context: { unloading: boolean }) => Promise<number>
  /**
   * HTTPS origins that receive `traceparent`, e.g. the API origin; other entries are ignored, so
   * a browser upgrade of an `http` URL can never carry it elsewhere. Only a request to an absolute URL
   * whose redirect mode is `manual` or `error`, outside `no-cors`, is traced, so the browser
   * can never follow a redirect with the header. `start` returns null for any other request
   * (relative URLs included: the caller resolves and sends the URL it passes) and while
   * paused, capped or torn down; the caller then sends no `traceparent`.
   */
  propagateTo: readonly string[]
  /** Delay before a queued batch is sent. Default 2000 ms. */
  flushDelayMs?: number
  /** Spans relayed per page lifetime. Default 50. */
  maxSpansPerPage?: number
  /** Pause after the relay answers 429. Default 60,000 ms. */
  pauseMs?: number
  /** Deadline for one relay request; a late batch is dropped. Default 10,000 ms. */
  sendTimeoutMs?: number
  /** Monotonic clock in milliseconds. Defaults to `performance.now`. */
  now?: () => number
  /** Defaults to `globalThis` (the window), for `pagehide`. */
  target?: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
}

export interface BrowserTracer {
  /** Start a span for `request`, or return null when it must not carry trace context. */
  start(request: TracedRequest): TracedRequestSpan | null
  /** Send queued spans now; never rejects. */
  flush(): Promise<void>
  /** Stop recording and drop queued spans. Later calls to `start` return null. */
  teardown(): void
}

interface QueuedSpan extends Omit<BrowserSpan, 'ageMs'> {
  endedAt: number
}

function parse(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

function isHttpsUrl(url: string): boolean {
  return parse(url)?.protocol === 'https:'
}

function isHttpsOrigin(origin: string): boolean {
  const url = parse(origin)
  return url?.protocol === 'https:' && url.origin === origin
}

export function createBrowserTracer(options: BrowserTracerOptions): BrowserTracer {
  const now = options.now ?? (() => performance.now())
  const target = options.target ?? (globalThis as unknown as EventTarget)
  const flushDelayMs = options.flushDelayMs ?? 2000
  const maxPerPage = options.maxSpansPerPage ?? 50
  const pauseMs = options.pauseMs ?? 60_000
  const sendTimeoutMs = options.sendTimeoutMs ?? 10_000
  const origins = new Set(options.propagateTo.filter(isHttpsOrigin))

  let queue: QueuedSpan[] = []
  let recorded = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pausedUntil = Number.NEGATIVE_INFINITY
  let state: 'active' | 'disabled' | 'closed' = 'active'
  let flushing: Promise<void> | null = null

  function recording(): boolean {
    return state === 'active' && now() >= pausedUntil && recorded < maxPerPage
  }

  async function sendWithDeadline(body: string, unloading: boolean): Promise<number> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(0)
      }, sendTimeoutMs)
    })
    const sending = options.send(body, controller.signal, { unloading })
    sending.catch(() => undefined)
    try {
      return await Promise.race([sending, deadline])
    } finally {
      clearTimeout(timer)
    }
  }

  function enqueue(span: QueuedSpan): void {
    if (!recording()) return
    recorded += 1
    queue.push(span)
    timer ??= setTimeout(() => {
      timer = undefined
      void flush()
    }, flushDelayMs)
  }

  async function sendBatch(batch: QueuedSpan[], unloading = false): Promise<void> {
    const t = now()
    const spans: BrowserSpan[] = []
    for (const { endedAt, ...span } of batch) {
      const ageMs = Math.max(0, Math.round(t - endedAt))
      if (ageMs <= MAX_BROWSER_SPAN_AGE_MS) spans.push({ ...span, ageMs })
    }
    if (spans.length === 0) return
    let status = 0
    try {
      status = await sendWithDeadline(JSON.stringify({ spans }), unloading)
    } catch {
      // A failed delivery drops this batch.
    }
    if (state !== 'active') return
    if (status === 404) {
      state = 'disabled'
      queue = []
    } else if (status === 429) {
      pausedUntil = now() + pauseMs
      queue = []
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0 && state === 'active') {
      await sendBatch(queue.splice(0, BROWSER_SPANS_MAX))
    }
  }

  function flush(): Promise<void> {
    clearTimeout(timer)
    timer = undefined
    flushing ??= drain().finally(() => {
      flushing = null
    })
    return flushing
  }

  const onPageHide = () => {
    try {
      clearTimeout(timer)
      timer = undefined
      while (queue.length > 0 && state === 'active') {
        void sendBatch(queue.splice(0, BROWSER_SPANS_MAX), true)
      }
    } catch {
      // Tracing must never become a source of errors.
    }
  }
  target.addEventListener('pagehide', onPageHide)

  return {
    start({ url, method, redirect, mode }) {
      // Only `manual` and `error` never forward the request to another URL. A `no-cors`
      // request keeps only safelisted headers: nothing to correlate.
      const following = redirect !== 'manual' && redirect !== 'error'
      if (!recording() || following || mode === 'no-cors') return null
      if (!(isHttpsUrl(url) && isApprovedDestination(url, origins))) return null
      const traceId = newTraceId()
      const spanId = newSpanId()
      const spanMethod = httpMethod(method)
      const startedAt = now()
      let ended = false
      return {
        traceparent: formatTraceparent({ traceId, spanId }, false),
        end(outcome) {
          if (ended) return
          ended = true
          const status = 'status' in outcome ? outcome.status : 0
          const endedAt = now()
          const durationMs = Math.round(endedAt - startedAt)
          if (durationMs >= 0 && durationMs <= MAX_BROWSER_SPAN_DURATION_MS) {
            enqueue({ traceId, spanId, method: spanMethod, status, durationMs, endedAt })
          }
        },
      }
    },
    flush,
    teardown() {
      if (state === 'closed') return
      state = 'closed'
      target.removeEventListener('pagehide', onPageHide)
      clearTimeout(timer)
      timer = undefined
      queue = []
    },
  }
}
