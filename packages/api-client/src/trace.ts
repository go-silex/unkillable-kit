/** The request the client is about to send, as it will send it. */
export type ApiTracedRequest = {
  /** Absolute URL, exactly the one passed to `fetch`. */
  url: string
  method: string
  redirect: string
  mode: string | undefined
}

/** One traced call: the `traceparent` value to send and the callback recording the outcome. */
export type ApiRequestSpan = {
  readonly traceparent: string
  end(outcome: { status: number } | { error: unknown }): void
}

/**
 * Request instrumentation, such as the browser tracer of `@kit/observability/browser-trace`.
 * `start` returns null when the request must not carry trace context. A throwing `start` or
 * `end` never changes the call: the request is then sent untraced, or its outcome kept.
 */
export type ApiRequestTracer = {
  start(request: ApiTracedRequest): ApiRequestSpan | null
}

const TRACEPARENT = 'traceparent'

/**
 * `url` parsed as `fetch` parses it, against the current document base, serialized: the client
 * sends exactly this string, so the URL checked is the URL sent.
 */
function resolveUrl(url: string): string | null {
  const base = (globalThis as { document?: { baseURI?: string } }).document?.baseURI
  try {
    return new URL(url, base).href
  } catch {
    return null
  }
}

/** Every tracer touchpoint, including the header value, fails closed: the call goes untraced. */
function startSafely(
  tracer: ApiRequestTracer,
  request: ApiTracedRequest,
  headers: Headers,
): ApiRequestSpan | null {
  try {
    const span = tracer.start(request)
    if (span) headers.set(TRACEPARENT, span.traceparent)
    return span
  } catch {
    headers.delete(TRACEPARENT)
    return null
  }
}

export function endSpan(
  span: ApiRequestSpan | null,
  outcome: { status: number } | { error: unknown },
): void {
  try {
    span?.end(outcome)
  } catch {
    // Telemetry never changes the call's result.
  }
}

/**
 * `request` is the client's own copy of the call options and `url` the one it sends: the values
 * checked are those sent. Returns the URL to send, absolute when it resolves.
 */
export function startSpan(
  tracer: ApiRequestTracer,
  url: string,
  request: { method?: string; redirect?: string; mode?: string },
  headers: Headers,
): { url: string; span: ApiRequestSpan | null } {
  headers.delete(TRACEPARENT)
  const absolute = resolveUrl(url)
  if (absolute === null) return { url, span: null }
  if (request.mode !== 'no-cors') request.redirect ??= 'error'
  const span = startSafely(
    tracer,
    {
      url: absolute,
      method: request.method ?? 'GET',
      redirect: request.redirect ?? 'follow',
      mode: request.mode,
    },
    headers,
  )
  return { url: absolute, span }
}
