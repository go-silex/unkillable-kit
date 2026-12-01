import { timingSafeEqualHex } from '@kit/auth'
import { createRemoteJWKSet, customFetch, errors, type JWTVerifyGetKey, jwtVerify } from 'jose'
import * as z from 'zod'
import { settle } from './bot'
import {
  CLOCK_TOLERANCE_S,
  JWKS_CACHE_MAX_AGE_MS,
  JWKS_COOLDOWN_MS,
  JWKS_TIMEOUT_MS,
  OIDC_ISSUER,
  OIDC_JWKS_URL,
  OIDC_TEAM_CLAIM,
  SLACK_ID,
} from './config'
import type { SlackOAuthTransactionRow } from './drizzle-schema'
import { base64url, sha256, sha256Hex, utf8 } from './encoding'
import { permanent } from './failures'
import { callSlack } from './http'
import { exchangeFailure, final } from './install'
import type { SlackContext } from './store'
import type { SlackOutcome } from './types'

/**
 * JWKS at its fixed URL through the injected fetch, redirects refused, cache ≤ 10 min,
 * cooldown 30 s, timeout 5 s. Neither `jku`, `x5u` nor the token issuer drives a fetch.
 */
export function createSlackJwks(fetchImpl: typeof fetch): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(OIDC_JWKS_URL), {
    cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
    cooldownDuration: JWKS_COOLDOWN_MS,
    timeoutDuration: JWKS_TIMEOUT_MS,
    [customFetch]: (url, init) =>
      url === OIDC_JWKS_URL
        ? fetchImpl(OIDC_JWKS_URL, { ...init, redirect: 'error' })
        : Promise.reject(new Error('@kit/slack: unexpected JWKS URL')),
  })
}

const tokenResponse = z.object({
  id_token: z.string().min(1).max(16_384),
  access_token: z.string().min(1).max(1024).optional(),
})

/** Claims checked beyond `jwtVerify`, which accepts extra audiences and ignores `at_hash`. */
function claimsSchema(clientId: string) {
  return z.object({
    iss: z.literal(OIDC_ISSUER),
    aud: z.union([z.literal(clientId), z.tuple([z.literal(clientId)])]),
    azp: z.literal(clientId).optional(),
    exp: z.int(),
    iat: z.int(),
    nbf: z.number().optional(),
    nonce: z.string().min(1).max(512),
    sub: z.string().regex(/^[!-~]{1,255}$/),
    [OIDC_TEAM_CLAIM]: z.string().regex(SLACK_ID),
    auth_time: z.number().nonnegative().optional(),
    at_hash: z.string().optional(),
  })
}

export type LinkedIdentity = Readonly<{ subject: string; teamId: string }>

/** Token exchange with the same redirect URI; only this direct answer's `id_token` counts. */
async function exchange(ctx: SlackContext, code: string) {
  const { clientId, clientSecret, userLinkRedirectUri } = ctx.options.oauth
  const response = await callSlack(
    ctx.options.fetch,
    'openid.connect.token',
    { kind: 'client', clientId, clientSecret },
    {
      form: { grant_type: 'authorization_code', code, redirect_uri: userLinkRedirectUri },
    },
  )
  if (response.kind === 'error') return exchangeFailure(response.error)
  const result = settle(response)
  if (result.status !== 'ok') return final(result)
  const body = tokenResponse.safeParse(result.value)
  return body.success
    ? ({ status: 'ok', value: body.data } as const)
    : permanent('invalid_response')
}

/** A JWKS outage is not an identity verdict; neither one links anything. */
function verifyFailure(error: unknown) {
  const outage =
    error instanceof errors.JWKSTimeout ||
    !(error instanceof errors.JOSEError) ||
    error.code === 'ERR_JOSE_GENERIC'
  return permanent(outage ? 'provider_unavailable' : 'identity_invalid')
}

/** at_hash: base64url of the left half of SHA-256 over this response's access token. */
async function atHashMatches(ctx: SlackContext, atHash: string, accessToken: string | undefined) {
  if (accessToken === undefined) return false
  const digest = await sha256(ctx.options.crypto, utf8(accessToken))
  return base64url(digest.slice(0, 16)) === atHash
}

/**
 * RS256 signature and JWKS through `jose`, then issuer, single audience, `azp`, times,
 * nonce, subject and workspace. Any failure refuses the link without widening scopes.
 */
export async function verifyIdentity(
  ctx: SlackContext,
  row: SlackOAuthTransactionRow,
  code: string,
): Promise<SlackOutcome<LinkedIdentity>> {
  const tokens = await exchange(ctx, code)
  if (tokens.status !== 'ok') return tokens
  const nowMs = ctx.options.now()
  let payload: unknown
  try {
    ;({ payload } = await jwtVerify(tokens.value.id_token, ctx.jwks, {
      issuer: OIDC_ISSUER,
      audience: ctx.options.oauth.clientId,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub', 'nonce', OIDC_TEAM_CLAIM],
      currentDate: new Date(nowMs),
      clockTolerance: CLOCK_TOLERANCE_S,
    }))
  } catch (error) {
    return verifyFailure(error)
  }
  const claims = claimsSchema(ctx.options.oauth.clientId).safeParse(payload)
  if (!claims.success) return permanent('identity_invalid')
  const c = claims.data
  const now = Math.floor(nowMs / 1000)
  const timely =
    c.exp > c.iat &&
    c.iat <= now + CLOCK_TOLERANCE_S &&
    c.iat >= now - 600 - CLOCK_TOLERANCE_S &&
    c.iat >= Math.floor(row.createdAt / 1000) - CLOCK_TOLERANCE_S
  const nonce = await timingSafeEqualHex(
    await sha256Hex(ctx.options.crypto, c.nonce),
    row.nonceHash ?? '',
  )
  const team = c[OIDC_TEAM_CLAIM]
  const atHash =
    c.at_hash === undefined || (await atHashMatches(ctx, c.at_hash, tokens.value.access_token))
  if (!(timely && nonce && atHash && team === row.expectedTeamId))
    return permanent('identity_invalid')
  return { status: 'ok', value: { subject: c.sub, teamId: team } }
}
