import {
  ApiError,
  type ApiFetchInit,
  apiErrorFieldErrors,
  fieldErrorsFirstMessages,
  HttpError,
  apiErrorToMessage as kitApiErrorToMessage,
  apiFetch as kitApiFetch,
} from '@kit/api-client'
import type { ErrorCodeName } from '@kit/types'
import type { Messages } from '../messages/fr'
import { requestTracer } from './tracing'

export { ApiError, apiErrorFieldErrors, fieldErrorsFirstMessages, HttpError }

export const API_BASE = import.meta.env.VITE_API_URL ?? ''
let principalGeneration = 0
let impersonationId = 'none'

type PrincipalOwnership =
  { kind: 'anonymous' | 'established' } | { kind: 'transition'; blockBusiness: boolean }

let ownership: PrincipalOwnership = { kind: 'anonymous' }

export function readPrincipalOwnership(): PrincipalOwnership['kind'] {
  return ownership.kind
}

export function settlePrincipal(kind: 'anonymous' | 'established'): void {
  if (ownership.kind !== kind) ownership = { kind }
}

export function beginPrincipalTransition(blockBusiness: boolean): void {
  ownership = { kind: 'transition', blockBusiness: blockBusiness || blocksBusiness() }
}

function blocksBusiness(): boolean {
  return ownership.kind === 'transition' && ownership.blockBusiness
}
const identityLosses = new WeakMap<HttpError, number>()

/** Only an owned, current identity read can mark a definitive loss. */
export function recordIdentityLoss(error: HttpError): void {
  if (!setImpersonationFence(null)) invalidatePrincipalGeneration()
  identityLosses.set(error, principalGeneration)
}

export function isCurrentIdentityLoss(error: unknown): boolean {
  return error instanceof HttpError && identityLosses.get(error) === principalGeneration
}

export function invalidatePrincipalGeneration(): void {
  principalGeneration += 1
}

export function setImpersonationFence(id: string | null): boolean {
  const next = id ?? 'none'
  if (next === impersonationId) return false
  impersonationId = next
  invalidatePrincipalGeneration()
  return true
}

export class StalePrincipalError extends Error {
  /** A non-GET request succeeded; its content is withheld, but a retry would repeat it. */
  readonly requestCompleted: boolean

  constructor(requestCompleted = false) {
    super('Response belongs to an earlier principal')
    this.requestCompleted = requestCompleted
  }
}

const CODE_TO_MSG: Record<ErrorCodeName, keyof Messages> = {
  UNAUTHORIZED: 'errUnauthorized',
  FORBIDDEN: 'errForbidden',
  NOT_FOUND: 'errNotFound',
  VALIDATION_ERROR: 'errValidation',
  CONFLICT: 'errConflict',
  INTERNAL_ERROR: 'errInternal',
  RATE_LIMITED: 'errRateLimited',
  INTEGRATION_NOT_CONFIGURED: 'errIntegrationNotConfigured',
}

/**
 * Map API / unknown errors to a user-facing string.
 * Prefer ErrorCode → app catalog (`m`); fall back to wire message then code.
 * App-owned i18n bridge over `@kit/api-client`.
 */
export function apiErrorToMessage(err: unknown, m: Messages): string {
  if (err instanceof StalePrincipalError && err.requestCompleted)
    return m.errCompletedSessionChanged
  const messages = Object.fromEntries(
    (Object.keys(CODE_TO_MSG) as ErrorCodeName[]).map((code) => {
      const key = CODE_TO_MSG[code]
      return [code, m[key] as string]
    }),
  ) as Partial<Record<ErrorCodeName, string>>
  return kitApiErrorToMessage(err, { fallback: m.error, messages })
}

/** Only identity reads and session lifecycle actions may dispatch while switching principal. */
export async function apiFetch<T>(
  path: string,
  init?: ApiFetchInit<T>,
  lane: 'business' | 'session-lifecycle' = 'business',
): Promise<T> {
  if (lane === 'business' && blocksBusiness()) throw new StalePrincipalError()
  const generation = principalGeneration
  // A notice during a local start or stop blocks business before the generation moves.
  const isStale = () =>
    generation !== principalGeneration || (lane === 'business' && blocksBusiness())
  const headers = new Headers(init?.headers)
  headers.set('X-Impersonation-Id', impersonationId)
  let result: T
  try {
    result = await kitApiFetch<T>(
      path,
      { ...init, headers },
      { baseUrl: API_BASE, trace: requestTracer() },
    )
  } catch (error) {
    if (isStale()) throw new StalePrincipalError()
    throw error
  }
  if (isStale()) {
    throw new StalePrincipalError(lane === 'business' && (init?.method ?? 'GET') !== 'GET')
  }
  return result
}
