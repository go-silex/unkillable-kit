import { type BrowserTracer, createBrowserTracer } from '@kit/observability/browser-trace'

/** Session-guarded span relay on the Example API; it answers 404 unless tracing is configured. */
const SPAN_RELAY_PATH = '/api/observability/spans'

let tracer: BrowserTracer | null = null

/**
 * The relay call itself is never traced: it uses plain `fetch`. Only the flush on page hide uses
 * `keepalive`, so routine relay traffic never consumes the page's shared keepalive budget.
 */
async function sendSpans(
  apiBase: string,
  body: string,
  signal: AbortSignal,
  unloading: boolean,
): Promise<number> {
  const response = await fetch(`${apiBase}${SPAN_RELAY_PATH}`, {
    method: 'POST',
    credentials: 'include',
    keepalive: unloading,
    headers: { 'content-type': 'application/json' },
    body,
    signal,
  })
  return response.status
}

/**
 * Opt-in: traces API client calls only when `VITE_OBSERVABILITY_TRACING` is `true`. Only the API
 * origin receives `traceparent`, and only over HTTPS (an `http` API, such as local development,
 * is not traced); spans carry ids, method, status and durations, never a URL.
 */
export function installRequestTracing(
  apiBase: string,
  enabled = import.meta.env.VITE_OBSERVABILITY_TRACING === 'true',
): BrowserTracer | null {
  if (!enabled || tracer) return tracer
  const apiOrigin = new URL(apiBase || '/', document.baseURI).origin
  tracer = createBrowserTracer({
    send: (body, signal, { unloading }) => sendSpans(apiBase, body, signal, unloading),
    propagateTo: [apiOrigin],
  })
  return tracer
}

/**
 * The API client's `trace` option, or undefined while tracing is off. With it, API calls are
 * sent with `redirect: 'error'` so `traceparent` can never follow a redirect: the Example API
 * answers its JSON routes directly, and a redirect fails loudly instead of leaking the header.
 */
export function requestTracer(): BrowserTracer | undefined {
  return tracer ?? undefined
}
