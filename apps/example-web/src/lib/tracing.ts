import { type BrowserTracer, createBrowserTracer } from '@kit/observability/browser-trace'

/** Session-guarded span relay on the Example API; it answers 404 unless tracing is configured. */
const SPAN_RELAY_PATH = '/api/observability/spans'

let tracer: BrowserTracer | null = null

/** The relay call itself is never traced. */
async function sendSpans(apiBase: string, body: string, signal: AbortSignal): Promise<number> {
  const response = await fetch(`${apiBase}${SPAN_RELAY_PATH}`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'content-type': 'application/json' },
    body,
    signal,
  })
  return response.status
}

/**
 * Opt-in: traces API calls only when `VITE_OBSERVABILITY_TRACING` is `true`. Only the API origin
 * receives `traceparent`; spans carry ids, method, status and durations, never a URL.
 */
export function installRequestTracing(
  apiBase: string,
  enabled = import.meta.env.VITE_OBSERVABILITY_TRACING === 'true',
): BrowserTracer | null {
  if (!enabled || tracer) return tracer
  const apiOrigin = new URL(apiBase || '/', document.baseURI).origin
  tracer = createBrowserTracer({
    send: (body, signal) => sendSpans(apiBase, body, signal),
    propagateTo: [apiOrigin],
  })
  return tracer
}

/**
 * The traced transport for the API client, or undefined while tracing is off. API calls are
 * sent with `redirect: 'error'` so `traceparent` can never follow a redirect: the Example API
 * answers its JSON routes directly, and a redirect fails loudly instead of leaking the header.
 */
export function tracedFetch(): typeof fetch | undefined {
  const traced = tracer?.fetch
  if (!traced) return undefined
  return (input, init) => traced(input, { ...init, redirect: init?.redirect ?? 'error' })
}
