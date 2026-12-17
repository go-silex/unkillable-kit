/**
 * Browser tracing entry: an explicit `fetch` wrapper for the App's own API client. It traces a
 * request to an approved origin whose caller disables redirect following, adds a fresh
 * `traceparent` to it, times it and relays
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
  TRACEPARENT_HEADER,
} from './trace-context'
import { mayCarryTraceparent } from './trace-propagation'

export { TRACEPARENT_HEADER } from './trace-context'

export interface BrowserTracerOptions {
  /**
   * Posts one JSON batch to the App's span relay and resolves with the HTTP status. It must not
   * go through the traced `fetch` and should abort on `signal`. A rejection counts as a failed
   * delivery.
   */
  send: (body: string, signal: AbortSignal) => Promise<number>
  /**
   * Origins that receive `traceparent`, e.g. the API origin. Only requests whose caller sets
   * `redirect: 'manual'` or `'error'` are traced, so the browser can never follow a redirect
   * with the header. Every other request, and every request while paused, capped or torn
   * down, is sent untraced and without any caller `traceparent`.
   */
  propagateTo: readonly string[]
  /** Underlying transport. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch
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
  /** `fetch` with a request span. The response and any rejection are returned unchanged. */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  /** Send queued spans now; never rejects. */
  flush(): Promise<void>
  /** Stop recording and drop queued spans. Later calls to `fetch` are sent untraced. */
  teardown(): void
}

interface QueuedSpan extends Omit<BrowserSpan, 'ageMs'> {
  endedAt: number
}

export function createBrowserTracer(options: BrowserTracerOptions): BrowserTracer {
  const transport = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const now = options.now ?? (() => performance.now())
  const target = options.target ?? (globalThis as unknown as EventTarget)
  const flushDelayMs = options.flushDelayMs ?? 2000
  const maxPerPage = options.maxSpansPerPage ?? 50
  const pauseMs = options.pauseMs ?? 60_000
  const sendTimeoutMs = options.sendTimeoutMs ?? 10_000
  const origins = new Set(options.propagateTo)

  let queue: QueuedSpan[] = []
  let recorded = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let pausedUntil = Number.NEGATIVE_INFINITY
  let state: 'active' | 'disabled' | 'closed' = 'active'
  let flushing: Promise<void> | null = null

  function recording(): boolean {
    return state === 'active' && now() >= pausedUntil && recorded < maxPerPage
  }

  async function sendWithDeadline(body: string): Promise<number> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(0)
      }, sendTimeoutMs)
    })
    const sending = options.send(body, controller.signal)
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

  async function sendBatch(batch: QueuedSpan[]): Promise<void> {
    const t = now()
    const spans: BrowserSpan[] = []
    for (const { endedAt, ...span } of batch) {
      const ageMs = Math.max(0, Math.round(t - endedAt))
      if (ageMs <= MAX_BROWSER_SPAN_AGE_MS) spans.push({ ...span, ageMs })
    }
    if (spans.length === 0) return
    let status = 0
    try {
      status = await sendWithDeadline(JSON.stringify({ spans }))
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
        void sendBatch(queue.splice(0, BROWSER_SPANS_MAX))
      }
    } catch {
      // Tracing must never become a source of errors.
    }
  }
  target.addEventListener('pagehide', onPageHide)

  return {
    async fetch(input, init) {
      // Built as `fetch` would (document base URL, referrer policy, redirect mode), so the
      // policy reads the request that is sent. The tracer owns traceparent on every call: a
      // caller's value never leaves through it, traced or not.
      let request: Request
      try {
        request = new Request(input, init)
      } catch {
        return transport(input, init)
      }
      if (!(recording() && mayCarryTraceparent(request, undefined, origins))) {
        request.headers.delete(TRACEPARENT_HEADER)
        return transport(request)
      }
      const traceId = newTraceId()
      const spanId = newSpanId()
      request.headers.set(TRACEPARENT_HEADER, formatTraceparent({ traceId, spanId }, false))
      // A `no-cors` request keeps only safelisted headers: nothing to correlate.
      if (!request.headers.has(TRACEPARENT_HEADER)) return transport(request)
      const method = httpMethod(request.method)
      const start = now()
      const finish = (status: number) => {
        const endedAt = now()
        const durationMs = Math.round(endedAt - start)
        if (durationMs >= 0 && durationMs <= MAX_BROWSER_SPAN_DURATION_MS) {
          enqueue({ traceId, spanId, method, status, durationMs, endedAt })
        }
      }
      let response: Response
      try {
        response = await transport(request)
      } catch (error) {
        finish(0)
        throw error
      }
      finish(response.status)
      return response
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
