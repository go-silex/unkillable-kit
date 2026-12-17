/**
 * The propagation policy of traced `fetch` calls. The tracer never re-creates redirect
 * handling, and it decides on the request it sends: the platform builds one `Request` from the
 * caller's arguments, the policy reads its URL and redirect mode, and that same `Request` goes
 * out. `traceparent` is set only on a request to an approved origin whose redirect mode is
 * `manual` or `error`, so the runtime can never forward the header elsewhere.
 */
import { isSecureUrl } from './otlp-export'
import { TRACEPARENT_HEADER } from './trace-context'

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

/** Whether `request` may carry `traceparent`: approved origin and no redirect following. */
export function mayCarryTraceparent(request: Request, origins: ReadonlySet<string>): boolean {
  return request.redirect !== 'follow' && origins.has(new URL(request.url).origin)
}

/** Set the tracer's `traceparent` on `request`, or remove any caller value when `value` is null. */
export function setTraceparent(request: Request, value: string | null): void {
  if (value === null) request.headers.delete(TRACEPARENT_HEADER)
  else request.headers.set(TRACEPARENT_HEADER, value)
}
