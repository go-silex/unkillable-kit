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
 * Whether the request body can be sent again on a 307/308 hop, as `fetch` does for a buffered
 * body. A stream, or a `Request` input carrying its own body, cannot: such requests are sent
 * unchanged and without `traceparent`, so native redirect handling applies.
 */
export function replayableBody(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  if (init?.body !== undefined && init.body !== null) return !(init.body instanceof ReadableStream)
  return !(input instanceof Request && input.body !== null)
}

/** The same request without any `traceparent`; untouched when it carries none. */
export function withoutTraceparent(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): [RequestInfo | URL, RequestInit | undefined] {
  const carried = new Headers(init?.headers ?? (input instanceof Request ? input.headers : {}))
  if (!carried.has(TRACEPARENT_HEADER)) return [input, init]
  carried.delete(TRACEPARENT_HEADER)
  if (init?.headers !== undefined || !(input instanceof Request)) {
    return [input, { ...init, headers: carried }]
  }
  return [new Request(input, { ...init, headers: carried }), undefined]
}

/**
 * The request a followed redirect sends next. `traceparent` survives only to an approved
 * origin, and `authorization` only within the same origin. A 307/308 hop resends the original
 * buffered body.
 */
function redirectRequest(
  current: Request,
  body: BodyInit | null,
  cf: unknown,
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
  const toGet = redirectsToGet(status, current.method)
  if (toGet) for (const name of REQUEST_BODY_HEADERS) headers.delete(name)
  const init: RequestInit = {
    method: toGet ? 'GET' : current.method,
    headers,
    redirect: 'manual',
    signal: current.signal,
  }
  if (!toGet && body !== null) init.body = body
  // Worker request options (`cf`) reach every hop, as with the native redirect.
  if (cf != null) Reflect.set(init, 'cf', cf)
  return new Request(target, init)
}

/** The Worker `cf` options of the first request, if any. */
function workerOptions(first: Request, init: RequestInit | undefined): unknown {
  return Reflect.get(first, 'cf') ?? (init ? Reflect.get(init, 'cf') : undefined)
}

/**
 * Send a replayable request with `traceparent`. A `follow` request follows redirects by hand,
 * at most 20 as `fetch` does, so a hop to an unapproved origin never carries the trace header.
 * The final response reports `redirected` as `fetch` would.
 */
export async function propagatingFetch(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  traceparent: string,
  approved: (url: URL) => boolean,
): Promise<Response> {
  const first = new Request(input, init)
  const headers = new Headers(first.headers)
  headers.set(TRACEPARENT_HEADER, traceparent)
  if (first.redirect !== 'follow') return fetchImpl(new Request(first, { headers }))
  const cf = workerOptions(first, init)
  let body: BodyInit | null = init?.body ?? null
  let current = new Request(first, { headers, redirect: 'manual' })
  for (let hops = 0; ; hops += 1) {
    const response = await fetchImpl(current)
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      if (hops > 0) Object.defineProperty(response, 'redirected', { value: true })
      return response
    }
    await response.body?.cancel().catch(() => undefined)
    if (hops >= MAX_REDIRECTS) throw new TypeError('Too many redirects')
    current = redirectRequest(current, body, cf, response.status, location, approved)
    if (current.method === 'GET' || current.method === 'HEAD') body = null
  }
}
