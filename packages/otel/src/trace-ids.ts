const TRACE_ID_RE = /^[0-9a-f]{32}$/
const SPAN_ID_RE = /^[0-9a-f]{16}$/
const ZERO_ID_RE = /^0+$/

/** A non-zero lowercase hex identifier; null when absent, malformed or all zeros. */
function hexId(raw: unknown, pattern: RegExp): string | null {
  if (typeof raw !== 'string') return null
  const id = raw.toLowerCase()
  return pattern.test(id) && !ZERO_ID_RE.test(id) ? id : null
}

/** A W3C trace id (32 hex characters, not all zeros), lowercased; null otherwise. */
export function traceIdOrNull(raw: unknown): string | null {
  return hexId(raw, TRACE_ID_RE)
}

/** A W3C span id (16 hex characters, not all zeros), lowercased; null otherwise. */
export function spanIdOrNull(raw: unknown): string | null {
  return hexId(raw, SPAN_ID_RE)
}
