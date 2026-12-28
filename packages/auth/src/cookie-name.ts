import { SESSION_COOKIE } from './session'

export type SessionCookieNameOpts = {
  /** Override cookie name (env SESSION_COOKIE_NAME). */
  name?: string | null
}

/**
 * Cookie name SSoT for dual-auth + originGuard.
 * Default remains `kit_session` (SESSION_COOKIE) for FE/API contract stability.
 */
export function sessionCookieName(opts?: SessionCookieNameOpts): string {
  return opts?.name?.trim() || SESSION_COOKIE
}
