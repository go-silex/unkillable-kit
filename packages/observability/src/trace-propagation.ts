import { isSecureUrl } from './otlp-export'
import { httpMethod, TRACEPARENT_HEADER } from './trace-context'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 20
/** Headers the Fetch standard removes when a redirect turns a request into a GET. */
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
]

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

export function requestUrl(input: RequestInfo | URL): URL | null {
  const raw = input instanceof Request ? input.url : String(input)
  return URL.canParse(raw) ? new URL(raw) : null
}

export function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  return httpMethod(init?.method ?? (input instanceof Request ? input.method : 'GET'))
}

/** Whether a redirect turns the request into a GET, per the Fetch standard. */
function redirectsToGet(status: number, method: string): boolean {
  if (status === 303) return method !== 'HEAD'
  return (status === 301 || status === 302) && method === 'POST'
}

/**
 * The request a followed redirect sends next. `traceparent` survives only to an approved
 * origin, and `authorization` only within the same origin.
 */
function redirectRequest(
  current: Request,
  replay: Request | null,
  status: number,
  location: string,
  approved: (url: URL) => boolean,
): Request {
  const from = new URL(current.url)
  const target = URL.canParse(location, from) ? new URL(location, from) : null
  if (!target || (target.protocol !== 'https:' && target.protocol !== 'http:')) {
    throw new TypeError('Invalid redirect location')
  }
  const headers = new Headers(current.headers)
  if (!approved(target)) headers.delete(TRACEPARENT_HEADER)
  if (target.origin !== from.origin) headers.delete('authorization')
  if (redirectsToGet(status, current.method)) {
    for (const name of REQUEST_BODY_HEADERS) headers.delete(name)
    return new Request(target, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: current.signal,
    })
  }
  const body = replay?.body ?? null
  const init: RequestInit & { duplex?: 'half' } = {
    method: current.method,
    headers,
    body,
    redirect: 'manual',
    signal: current.signal,
  }
  if (body) init.duplex = 'half'
  return new Request(target, init)
}

/**
 * Send `first` with `traceparent`. A `follow` request follows redirects by hand, at most 20 as
 * `fetch` does, so a hop to another origin never carries the trace header.
 */
export async function propagatingFetch(
  fetchImpl: typeof fetch,
  first: Request,
  traceparent: string,
  approved: (url: URL) => boolean,
): Promise<Response> {
  const headers = new Headers(first.headers)
  headers.set(TRACEPARENT_HEADER, traceparent)
  if (first.redirect !== 'follow') return fetchImpl(new Request(first, { headers }))
  let current = new Request(first, { headers, redirect: 'manual' })
  for (let hops = 0; ; hops += 1) {
    const replay = current.body === null ? null : current.clone()
    const response = await fetchImpl(current)
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response
    await response.body?.cancel().catch(() => undefined)
    if (hops >= MAX_REDIRECTS) throw new TypeError('Too many redirects')
    current = redirectRequest(current, replay, response.status, location, approved)
  }
}
