/**
 * The propagation policy of traced `fetch` calls. The tracer never builds or re-creates the
 * outgoing request: the runtime does, from the caller's own arguments. The tracer only reads the
 * destination, redirect mode and headers by property access, then changes one header.
 * `traceparent` is set only on a request to an approved origin whose redirect mode is `manual`
 * or `error`, so the runtime can never forward it elsewhere; a caller's value is removed from
 * every other request.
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

/** A `Request` from any realm: duck-typed, since `instanceof` fails across realms. */
function requestOf(input: RequestInfo | URL): Request | null {
  if (typeof input !== 'object' || input === null || input instanceof URL) return null
  return typeof (input as { url?: unknown }).url === 'string' ? (input as Request) : null
}

export function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): HttpMethod {
  return httpMethod(init?.method ?? requestOf(input)?.method ?? 'GET')
}

/**
 * Whether the request may carry `traceparent`: its destination is approved and its redirect
 * mode is not `follow`. `base` resolves a relative URL as the runtime would.
 */
export function mayCarryTraceparent(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  origins: ReadonlySet<string>,
  base?: string,
): boolean {
  const request = requestOf(input)
  const redirect = init?.redirect ?? request?.redirect ?? 'follow'
  if (redirect === 'follow') return false
  const raw = request ? request.url : String(input)
  return URL.canParse(raw, base) && origins.has(new URL(raw, base).origin)
}

/**
 * The caller's arguments with only `traceparent` changed: set to `value`, or removed when
 * `value` is null. The returned options inherit every other caller option, including
 * runtime-specific ones, so the runtime builds the request it would have built. Returns the
 * arguments unchanged when there is nothing to remove, or when the headers are invalid so that
 * `fetch` rejects as it would.
 */
export function withTraceparent(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  value: string | null,
): [RequestInfo | URL, RequestInit | undefined] {
  let headers: Headers
  try {
    headers = new Headers(init?.headers ?? requestOf(input)?.headers ?? {})
  } catch {
    return [input, init]
  }
  if (value === null) {
    if (!headers.has(TRACEPARENT_HEADER)) return [input, init]
    headers.delete(TRACEPARENT_HEADER)
  } else {
    headers.set(TRACEPARENT_HEADER, value)
  }
  const overlay: RequestInit = Object.create(init ?? null, {
    headers: { value: headers, enumerable: true, writable: true, configurable: true },
  })
  return [input, overlay]
}
