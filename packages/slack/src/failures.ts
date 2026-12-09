import type { SlackErrorCode, SlackFailure } from './types'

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
  'thread_not_found',
  'message_not_found',
  'cannot_dm_bot',
  'method_not_supported_for_channel_type',
])
const PAYLOAD = new Set([
  'invalid_blocks',
  'invalid_blocks_format',
  'invalid_arguments',
  'metadata_too_large',
  'invalid_metadata_format',
  'invalid_metadata_schema',
  'no_text',
  'msg_too_long',
  'too_many_attachments',
])
/** `oauth.v2.access` answers about the authorization code, then about the App configuration. */
export const EXCHANGE_FLOW = new Set(['invalid_code', 'code_already_used', 'code_expired'])
export const EXCHANGE_CONFIG = new Set([
  'bad_client_secret',
  'bad_redirect_uri',
  'invalid_client_id',
  'invalid_grant_type',
  'oauth_authorization_url_mismatch',
])
const DOCUMENTED = [
  'ratelimited',
  'missing_scope',
  'access_denied',
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'account_inactive',
  'token_expired',
  'invalid_cursor',
  'users_not_found',
  'not_allowed_token_type',
  'team_access_not_granted',
  'ekm_access_denied',
  'org_login_required',
  'enterprise_is_restricted',
  'two_factor_setup_required',
  'invalid_charset',
  'invalid_form_data',
  'invalid_json',
  'json_not_object',
  'invalid_post_type',
  'missing_post_type',
  'method_deprecated',
  'deprecated_endpoint',
  'unknown_method',
  'accesslimited',
  'team_added_to_org',
]
const KNOWN = new Set([
  ...RETRYABLE_PROVIDER,
  ...DESTINATION,
  ...PAYLOAD,
  ...EXCHANGE_FLOW,
  ...EXCHANGE_CONFIG,
  ...DOCUMENTED,
])
const HTTP_STATUS = /^http_[1-5][0-9]{2}$/

/**
 * Only Slack codes documented for the methods called here (all `[a-z0-9_]{1,64}`) or an HTTP
 * status leave the Package: a well-formed echo of a credential becomes `unknown_error`.
 */
function providerCode(raw: string): string {
  return KNOWN.has(raw) || HTTP_STATUS.test(raw) ? raw : 'unknown_error'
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
 * Strict decimal digits as a safe integer. Leading zeroes are insignificant.
 * `0` becomes 1 s; absent or invalid is omitted. The value is never clamped.
 */
export function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^[0-9]+$/.test(header)) return undefined
  const stripped = header.replace(/^0+/, '')
  if (stripped.length === 0) return 1
  if (stripped.length > 16) return undefined
  const seconds = Number(stripped)
  if (!Number.isSafeInteger(seconds)) return undefined
  return seconds
}
