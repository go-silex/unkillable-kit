import type { SQL } from 'drizzle-orm'
import * as z from 'zod'
import type { SlackKeyring, SlackOptions, SlackSessionActor } from './types'

export const SLACK_API_ORIGIN = 'https://slack.com'
export const OAUTH_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize'
export const OIDC_AUTHORIZE_URL = 'https://slack.com/openid/connect/authorize'
export const OIDC_JWKS_URL = 'https://slack.com/openid/connect/keys'
export const OIDC_ISSUER = 'https://slack.com'
export const OIDC_TEAM_CLAIM = 'https://slack.com/team_id'

/** Bot scopes of ADR-0021; the OIDC flow asks `openid` only. */
const BOT_SCOPES = [
  'chat:write',
  'chat:write.public',
  'channels:read',
  'groups:read',
  'im:write',
  'users:read',
  'users:read.email',
] as const

/** Opt-in history scopes. Requested and required only when `history` is enabled. */
export const HISTORY_SCOPES = ['channels:history', 'groups:history'] as const

export function installationScopes(history: boolean): readonly string[] {
  return history ? [...BOT_SCOPES, ...HISTORY_SCOPES] : BOT_SCOPES
}

export const STATE_TTL_MS = 600_000
export const EMAIL_HINT_TTL_MS = 300_000
export const REQUEST_TIMEOUT_MS = 10_000
export const JWKS_CACHE_MAX_AGE_MS = 600_000
export const JWKS_COOLDOWN_MS = 30_000
export const JWKS_TIMEOUT_MS = 5_000
/** JWT clock tolerance, in seconds. */
export const CLOCK_TOLERANCE_S = 60

/** Slack workspace, user and bot IDs. */
export const SLACK_ID = /^[A-Z0-9]{1,64}$/
/** Public or private channel IDs; DMs go through a User address. */
export const CHANNEL_ID = /^[CG][A-Z0-9]{2,63}$/

const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/

function invalid(field: string): never {
  // The field name only: options carry secrets and are never serialized into errors.
  throw new Error(`@kit/slack: invalid configuration (${field})`)
}

function requireText(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 2048) invalid(field)
}

function requireRedirect(value: unknown, field: string): void {
  requireText(value, field)
  const url = URL.canParse(value as string) ? new URL(value as string) : null
  if (url?.protocol !== 'https:' || url.hash || url.username || url.password) invalid(field)
}

function requireKey(entry: SlackKeyring['current'] | undefined, field: string): void {
  if (!(entry && typeof entry.id === 'string' && KEY_ID.test(entry.id))) invalid(`${field}.id`)
  const key = entry.key as CryptoKey | undefined
  const algorithm = key?.algorithm
  const length = algorithm && 'length' in algorithm ? algorithm.length : undefined
  const usable =
    key?.type === 'secret' &&
    key.extractable === false &&
    algorithm?.name === 'AES-GCM' &&
    length === 256 &&
    key.usages.includes('encrypt') &&
    key.usages.includes('decrypt')
  if (!usable) invalid(`${field}.key`)
}

export type SlackExclusiveUserLinks = Readonly<{
  /**
   * Narrows who may link. Returns a self-contained SQL condition over the same database, never a
   * precomputed result; anything but true refuses. Trusted server code: bind every value.
   */
  guard?: (actor: SlackSessionActor) => SQL
}>

const linkPolicy = z.strictObject({
  guard: z.custom((value) => typeof value === 'function').optional(),
})

/** A mistyped policy must not silently fall back to replaceable links. */
function assertExclusiveUserLinks(value: unknown): void {
  if (value !== undefined && !linkPolicy.safeParse(value).success) invalid('exclusiveUserLinks')
}

function assertHistoryOption(history: unknown): void {
  if (history !== undefined && typeof history !== 'boolean') invalid('history')
}

/** Construction refuses incomplete OAuth configuration, non-HTTPS redirects and an invalid keyring. */
export function assertSlackOptions(options: SlackOptions): void {
  if (!options || typeof options !== 'object') invalid('options')
  if (!options.database || typeof options.database.prepare !== 'function') invalid('database')
  requireText(options.deploymentId, 'deploymentId')
  const oauth = options.oauth
  if (!oauth || typeof oauth !== 'object') invalid('oauth')
  requireText(oauth.clientId, 'oauth.clientId')
  requireText(oauth.clientSecret, 'oauth.clientSecret')
  requireText(oauth.expectedAppId, 'oauth.expectedAppId')
  requireRedirect(oauth.installationRedirectUri, 'oauth.installationRedirectUri')
  requireRedirect(oauth.userLinkRedirectUri, 'oauth.userLinkRedirectUri')
  if (oauth.installationRedirectUri === oauth.userLinkRedirectUri)
    invalid('oauth.userLinkRedirectUri')
  requireKey(options.keyring?.current, 'keyring.current')
  if (options.keyring.previous !== undefined) {
    requireKey(options.keyring.previous, 'keyring.previous')
    if (options.keyring.previous.id === options.keyring.current.id) invalid('keyring.previous.id')
  }
  for (const name of ['fetch', 'now', 'audit'] as const) {
    if (typeof options[name] !== 'function') invalid(name)
  }
  if (!options.crypto?.subtle || typeof options.crypto.getRandomValues !== 'function')
    invalid('crypto')
  assertHistoryOption(options.history)
  assertExclusiveUserLinks(options.exclusiveUserLinks)
}
