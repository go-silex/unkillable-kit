import { isRateLimited, isServerError } from '@kit/auth/react'
import type { Messages } from '../messages/fr'
import { ApiError, apiErrorToMessage, HttpError, StalePrincipalError } from './api'

export { isRateLimited, isServerError }

/** Kit envelope fields and status from any HTTP response. */
function resolveStatusCode(err: unknown): { status: number | null; code: string | null } {
  if (err instanceof ApiError) return { status: err.status, code: err.code }
  if (err instanceof HttpError) return { status: err.status, code: null }
  return { status: null, code: null }
}

/**
 * Map errors for **profile / non-password** account surfaces.
 * Never uses change-password copy (wrong password / reauth-for-password).
 */
export function profileErrorMessage(err: unknown, m: Messages): string {
  const { status, code } = resolveStatusCode(err)
  if (status === 401 || code === 'UNAUTHORIZED') return m.errUnauthorized
  if (status === 429 || code === 'RATE_LIMITED') return m.errRateLimited
  if (status === 400 || code === 'VALIDATION_ERROR') return m.errValidation
  // An error without a status counts as a server error, which would hide an accepted write.
  const writeAccepted = err instanceof StalePrincipalError && err.writeAccepted
  if (isServerError(err) && !writeAccepted) return m.errInternal
  return apiErrorToMessage(err, m)
}

/**
 * Map errors for **password sign-in** only.
 *
 * Wire: example-api normalizes failed POST `/api/auth/sign-in/email` to
 * **401 + UNAUTHORIZED** kit envelope (anti-enumeration) — see
 * `sign-in-anti-enum.ts`. 429 remains rate-limited.
 *
 * UI: still collapse residual 400/403 / VALIDATION / FORBIDDEN to `loginFailed`
 * so client-side validators and legacy BA envelopes never leak distinct copy.
 */
export function loginErrorMessage(err: unknown, m: Messages): string {
  const { status, code } = resolveStatusCode(err)
  if (status === 429 || code === 'RATE_LIMITED') return m.errRateLimited
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    code === 'UNAUTHORIZED' ||
    code === 'FORBIDDEN' ||
    code === 'VALIDATION_ERROR'
  ) {
    return m.loginFailed
  }
  if (isServerError(err)) return m.errInternal
  return apiErrorToMessage(err, m)
}

/**
 * Map errors for **public sign-up** only.
 * Collapse existence / validation residuals to one copy (no account enumeration).
 * 403 = signup disabled on the API (flag off) — distinct so the user can go to login.
 */
export function signupErrorMessage(err: unknown, m: Messages): string {
  const { status, code } = resolveStatusCode(err)
  if (status === 429 || code === 'RATE_LIMITED') return m.errRateLimited
  if (status === 403 || code === 'FORBIDDEN') return m.signUpDisabled
  if (
    status === 400 ||
    status === 401 ||
    status === 409 ||
    status === 422 ||
    code === 'UNAUTHORIZED' ||
    code === 'VALIDATION_ERROR' ||
    code === 'CONFLICT'
  ) {
    return m.signUpFailed
  }
  if (isServerError(err)) return m.errInternal
  return apiErrorToMessage(err, m)
}
