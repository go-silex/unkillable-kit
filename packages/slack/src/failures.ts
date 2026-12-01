import type { SlackErrorCode, SlackFailure } from './types'

const PROVIDER_CODE = /^[a-z0-9_]{1,64}$/

/** Slack error codes that stay retryable for the attempt (ADR-0021 classification). */
const RETRYABLE_PROVIDER = new Set([
  'service_unavailable',
  'internal_error',
  'fatal_error',
  'request_timeout',
])
const DESTINATION = new Set([
  'channel_not_found',
  'is_archived',
  'not_in_channel',
  'restricted_action',
  'no_permission',
  'user_not_found',
  'user_not_visible',
  'user_disabled',
  'cannot_dm_bot',
  'method_not_supported_for_channel_type',
])
const PAYLOAD = new Set([
  'invalid_blocks',
  'invalid_blocks_format',
  'invalid_arguments',
  'no_text',
  'msg_too_long',
  'too_many_attachments',
])

/** Provider codes outside `[a-z0-9_]{1,64}` never leave the Package. */
export function providerCode(raw: string): string {
  return PROVIDER_CODE.test(raw) ? raw : 'unknown_error'
}

export function permanent(code: SlackErrorCode, provider?: string): SlackFailure {
  return provider === undefined
    ? { status: 'permanent', code }
    : { status: 'permanent', code, providerCode: providerCode(provider) }
}

export function retryable(
  code: SlackErrorCode,
  provider?: string,
  retryAfterSeconds?: number,
): SlackFailure {
  return {
    status: 'retryable',
    code,
    ...(provider === undefined ? {} : { providerCode: providerCode(provider) }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  }
}

/** Classifies a Slack `ok:false` code that is not an authentication outcome. */
export function classifyProviderError(error: string, retryAfterSeconds?: number): SlackFailure {
  if (error === 'ratelimited') return retryable('rate_limited', error, retryAfterSeconds)
  if (RETRYABLE_PROVIDER.has(error)) return retryable('provider_unavailable', error)
  if (DESTINATION.has(error)) return permanent('destination_invalid', error)
  if (error === 'missing_scope') return permanent('missing_scope', error)
  if (PAYLOAD.has(error)) return permanent('payload_invalid', error)
  return permanent('provider_error', error)
}

/**
 * Strict digits as a safe integer; `0` becomes 1 s; absent or invalid is omitted.
 * The value is a minimum and is never clamped.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^[0-9]{1,16}$/.test(header)) return undefined
  const seconds = Number(header)
  if (!Number.isSafeInteger(seconds)) return undefined
  return seconds === 0 ? 1 : seconds
}
