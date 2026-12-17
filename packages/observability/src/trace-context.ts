/**
 * W3C Trace Context (`traceparent`) primitives shared by the browser and server tracers: fresh
 * random identifiers, strict parsing of untrusted headers and the server's sampling decision.
 * No baggage and no `tracestate` are read or written.
 */

export const TRACEPARENT_HEADER = 'traceparent'

/** 32 lowercase hex characters, never all zeros. */
const TRACE_ID_RE = /^[0-9a-f]{32}$/
/** 16 lowercase hex characters, never all zeros. */
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const ZERO_RE = /^0+$/
/** Longest header value parsed; anything longer is treated as absent. */
const MAX_TRACEPARENT_CHARS = 256
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/

export interface SpanContext {
  traceId: string
  spanId: string
}

export interface IncomingContext {
  traceId: string
  parentSpanId: string
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes)
  let hex: string
  do {
    crypto.getRandomValues(buffer)
    hex = ''
    for (const byte of buffer) hex += HEX[byte]
  } while (ZERO_RE.test(hex))
  return hex
}

/** A fresh random trace id: 16 random bytes, never all zeros. */
export function newTraceId(): string {
  return randomHex(16)
}

/** A fresh random span id: 8 random bytes, never all zeros. */
export function newSpanId(): string {
  return randomHex(8)
}

export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID_RE.test(value) && !ZERO_RE.test(value)
}

export function isSpanId(value: unknown): value is string {
  return typeof value === 'string' && SPAN_ID_RE.test(value) && !ZERO_RE.test(value)
}

/**
 * Parse one untrusted `traceparent` value. Returns null for anything W3C Trace Context does not
 * accept: wrong length or case, version `ff`, version `00` with trailing data, zero ids, or a
 * combined value from repeated headers. The sender's sampled flag is not returned: the server
 * decides sampling itself.
 */
export function parseTraceparent(value: string | null | undefined): IncomingContext | null {
  if (typeof value !== 'string' || value.length > MAX_TRACEPARENT_CHARS) return null
  const match = TRACEPARENT_RE.exec(value)
  if (!match) return null
  const [, version, traceId, parentSpanId, , rest] = match
  if (version === 'ff' || (version === '00' && rest !== undefined)) return null
  if (!(isTraceId(traceId) && isSpanId(parentSpanId))) return null
  return { traceId, parentSpanId }
}

export function formatTraceparent(context: SpanContext, sampled: boolean): string {
  return `00-${context.traceId}-${context.spanId}-${sampled ? '01' : '00'}`
}

/** HTTP methods recorded on spans; any other method is recorded as `_OTHER`. */
export const HTTP_METHODS = [
  'CONNECT',
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
  'QUERY',
  'TRACE',
  '_OTHER',
] as const

export type HttpMethod = (typeof HTTP_METHODS)[number]

export function httpMethod(raw: string | undefined): HttpMethod {
  const method = (raw ?? 'GET').toUpperCase()
  return (HTTP_METHODS as readonly string[]).includes(method) ? (method as HttpMethod) : '_OTHER'
}

/** Most browser spans the span relay accepts in one request. */
export const BROWSER_SPANS_MAX = 10
/** Largest span relay request body, in bytes. */
export const BROWSER_SPANS_MAX_BYTES = 2048
/** Longest browser span duration accepted, in milliseconds. */
export const MAX_BROWSER_SPAN_DURATION_MS = 300_000
/** Oldest browser span accepted, in milliseconds between its end and its relay. */
export const MAX_BROWSER_SPAN_AGE_MS = 600_000

/**
 * One browser request span on the wire. Times are relative: the server places the span on its
 * own clock (`end = now - ageMs`). `status` is the HTTP status, or 0 when the request failed
 * without a response.
 */
export interface BrowserSpan {
  traceId: string
  spanId: string
  method: HttpMethod
  status: number
  durationMs: number
  ageMs: number
}

/**
 * Deterministic ratio sampling on the trace id's last 32 bits, so every server instance and the
 * browser relay reach the same decision for one trace without shared state.
 */
export function sampledByRatio(traceId: string, ratio: number): boolean {
  if (ratio <= 0) return false
  if (ratio >= 1) return true
  return Number.parseInt(traceId.slice(-8), 16) < Math.floor(ratio * 0x1_0000_0000)
}
