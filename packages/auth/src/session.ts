/** Cookie names and parsing for Kit SPA sessions (ADR-0002). */
export const SESSION_COOKIE = 'kit_session'

const HOST_PREFIX = '__Host-'

/**
 * Browsers trim only spaces and tabs around a cookie name (RFC 6265bis). JavaScript `trim()` also
 * strips U+00A0 and other Unicode spaces, so it would read a sibling-set `\u00a0__Host-x` cookie,
 * which escapes the browser's prefix rules, as `__Host-x`. A regex alternation of the two ends is
 * polynomial on a long run of tabs, so this is a scan.
 */
export function trimCookieName(name: string): string {
  let start = 0
  let end = name.length
  while (start < end && (name.charCodeAt(start) === 32 || name.charCodeAt(start) === 9)) start++
  while (end > start && (name.charCodeAt(end - 1) === 32 || name.charCodeAt(end - 1) === 9)) end--
  return name.slice(start, end)
}

export function parseCookie(header: string | null | undefined, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const [k, ...rest] = trimCookieName(part).split('=')
    if (k === name) return rest.join('=') || null
  }
  return null
}

/**
 * Kit on-wire names: logical `name` (dev/test) or `__Host-${name}` (staging/prod).
 * originGuard must use this — `sessionCookieNameFromEnv` is the logical name only.
 */
export function parseSessionCookie(header: string | null | undefined, name: string): string | null {
  return parseCookie(header, name) ?? parseCookie(header, `${HOST_PREFIX}${name}`)
}
