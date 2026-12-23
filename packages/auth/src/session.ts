import { parseCookie } from '@kit/core'

/** Cookie names and parsing for Kit SPA sessions (ADR-0002). */
export const SESSION_COOKIE = 'kit_session'

const HOST_PREFIX = '__Host-'

export { parseCookie }

/**
 * Kit on-wire names: logical `name` (dev/test) or `__Host-${name}` (staging/prod).
 * originGuard must use this — `sessionCookieNameFromEnv` is the logical name only.
 */
export function parseSessionCookie(header: string | null | undefined, name: string): string | null {
  return parseCookie(header, name) ?? parseCookie(header, `${HOST_PREFIX}${name}`)
}
