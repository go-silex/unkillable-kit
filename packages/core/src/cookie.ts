/**
 * RFC 6265bis linear-time HTTP `Cookie` header parsing helpers.
 *
 * Browsers trim only HTTP optional whitespace (OWS: SP 0x20 and HTAB 0x09)
 * around cookie names and values. JavaScript `String.prototype.trim()` also
 * strips Unicode whitespace such as U+00A0, which would normalize a
 * sibling-set `\u00a0__Host-*` cookie into a `__Host-*` name. A regex
 * alternation across both ends triggers polynomial backtracking (CodeQL
 * `js/polynomial-redos`) on long runs of tabs, so scanning uses O(n)
 * character-code loops.
 */

function isCookieOws(code: number): boolean {
  return code === 32 || code === 9
}

function skipLeadingOws(value: string, start: number, end: number): number {
  let index = start
  while (index < end && isCookieOws(value.charCodeAt(index))) index++
  return index
}

function skipTrailingOws(value: string, start: number, end: number): number {
  let index = end
  while (index > start && isCookieOws(value.charCodeAt(index - 1))) index--
  return index
}

/** Trim only HTTP optional whitespace (SP and HTAB) in linear time. */
export function trimCookieOws(value: string): string {
  const start = skipLeadingOws(value, 0, value.length)
  const end = skipTrailingOws(value, start, value.length)
  return start === 0 && end === value.length ? value : value.slice(start, end)
}

type CookieEntry = {
  hasValue: boolean
  value: string
}

function matchSegment(
  header: string,
  name: string,
  start: number,
  end: number,
  eq: number,
): CookieEntry | null {
  if (eq === -1) {
    return end - start === name.length && header.startsWith(name, start)
      ? { hasValue: false, value: '' }
      : null
  }
  const nameEnd = skipTrailingOws(header, start, eq)
  if (nameEnd - start !== name.length || !header.startsWith(name, start)) return null
  const valStart = skipLeadingOws(header, eq + 1, end)
  return { hasValue: true, value: header.slice(valStart, end) }
}

function advanceNextEq(header: string, nextEq: number, start: number): number {
  return nextEq !== -1 && nextEq < start ? header.indexOf('=', start) : nextEq
}

/**
 * Scan `;`-separated cookie pairs in O(n) time, invoking `onMatch` for each
 * pair whose exact OWS-trimmed wire name equals `name` (including bare tokens
 * without `=`). Tracking `nextEq` monotonically avoids O(n^2) re-scanning on
 * semicolon-heavy headers without `=`.
 */
function scanCookieMatches(
  header: string,
  name: string,
  onMatch: (entry: CookieEntry) => boolean,
): void {
  const len = header.length
  let pos = 0
  let nextEq = header.indexOf('=')
  while (pos < len) {
    const semi = header.indexOf(';', pos)
    const segEnd = semi === -1 ? len : semi
    const start = skipLeadingOws(header, pos, segEnd)
    const end = skipTrailingOws(header, start, segEnd)
    pos = semi === -1 ? len : semi + 1
    if (start === end) continue

    nextEq = advanceNextEq(header, nextEq, start)
    const eq = nextEq !== -1 && nextEq < end ? nextEq : -1
    const match = matchSegment(header, name, start, end, eq)
    if (match && !onMatch(match)) return
  }
}

/**
 * Return the value of the first occurrence of `name` in an HTTP `Cookie`
 * header, or `null` when absent, empty, or malformed. Matches exact wire names
 * after trimming HTTP OWS (SP / HTAB) only.
 */
export function parseCookie(header: string | null | undefined, name: string): string | null {
  if (!(header && name)) return null
  let result: string | null = null
  scanCookieMatches(header, name, (entry) => {
    result = entry.hasValue && entry.value.length > 0 ? entry.value : null
    return false
  })
  return result
}

/**
 * Return the value of `name` in an HTTP `Cookie` header only when it appears
 * exactly once with a non-empty value, or `null` when absent, empty, malformed,
 * or duplicated (including when another occurrence has no `=`). Matches exact
 * wire names after trimming HTTP OWS (SP / HTAB) only.
 */
export function parseUniqueCookie(header: string | null | undefined, name: string): string | null {
  if (!(header && name)) return null
  let count = 0
  let result: string | null = null
  scanCookieMatches(header, name, (entry) => {
    count++
    if (count > 1) {
      result = null
      return false
    }
    result = entry.hasValue && entry.value.length > 0 ? entry.value : null
    return true
  })
  return result
}
