/**
 * The propagation policy of traced `fetch` calls. The tracer never re-creates redirect
 * handling: it adds `traceparent` only to a request whose caller already disables redirect
 * following (`redirect: 'manual'` or `'error'`) and whose origin is approved, so the runtime can
 * never forward the header elsewhere. Every other request is sent exactly as given.
 */
import { isSecureUrl } from './otlp-export'
import { type HttpMethod, httpMethod, TRACEPARENT_HEADER } from './trace-context'

export function approvedOrigins(origins: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>()
  for (const origin of origins) {
    const url = URL.canParse(origin) ? new URL(origin) : null
    if (!url || url.origin !== origin || !isSecureUrl(url)) {
      throw new TypeError('Invalid propagation origin')
    }
    set.add(origin)
  }
  return set
}

export function requestUrl(input: RequestInfo | URL, base?: string): URL | null {
  const raw = input instanceof Request ? input.url : String(input)
  return URL.canParse(raw, base) ? new URL(raw, base) : null
}

export function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): HttpMethod {
  return httpMethod(init?.method ?? (input instanceof Request ? input.method : 'GET'))
}

/** Whether the runtime cannot follow a redirect of this request to another destination. */
export function followsNoRedirect(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): boolean {
  const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
  return redirect === 'manual' || redirect === 'error'
}

function headersOf(input: RequestInfo | URL, init: RequestInit | undefined): Headers {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}))
}

export function carriesTraceparent(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): boolean {
  return headersOf(input, init).has(TRACEPARENT_HEADER)
}

/** The request's headers with `traceparent` set to `value`, or removed when `value` is null. */
export function traceHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  value: string | null,
): Headers {
  const headers = headersOf(input, init)
  if (value === null) headers.delete(TRACEPARENT_HEADER)
  else headers.set(TRACEPARENT_HEADER, value)
  return headers
}
