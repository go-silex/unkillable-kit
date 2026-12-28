import { createRemoteJWKSet, type JWTPayload, customFetch as jwksFetch, jwtVerify } from 'jose'
import { type CustomFetch, None } from 'openid-client'
import * as z from 'zod'
import { discoverIssuer, httpsUrl, ISSUER_TIMEOUT_S } from './oidc-issuer'
import type { OidcLogoutNotice } from './oidc-session'

const LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout'
/** Same tolerance as the ID token checks of the client. */
const CLOCK_TOLERANCE_S = 30

const logoutClaims = z
  .object({
    iss: z.string(),
    iat: z.number(),
    sub: z.string().min(1).optional(),
    sid: z.string().min(1).optional(),
    events: z.object({ [LOGOUT_EVENT]: z.looseObject({}) }),
    // Its presence marks an ID token.
    nonce: z.undefined().optional(),
  })
  .refine(({ sub, sid }) => sub ?? sid)

export type OidcLogoutReceiverOptions = {
  /** Exact HTTPS issuer identifier, as for `createOidcClient`. */
  issuer: string
  /** The audience every logout token must name. */
  clientId: string
  /** Reaches the issuer another way, such as a service binding. Defaults to the global `fetch`. */
  fetch?: CustomFetch
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

export type OidcLogoutReceiver = {
  /**
   * Answers the issuer's back-channel logout request. `apply` runs only for a valid token; the
   * response is 200 once it resolves, 400 for an invalid request and 503 when the issuer's keys
   * cannot be read. An error of `apply` propagates, so the App reports a failure.
   */
  receive: (
    request: Request,
    apply: (notice: OidcLogoutNotice) => Promise<unknown>,
  ) => Promise<Response>
}

function toNotice(payload: JWTPayload): OidcLogoutNotice | undefined {
  const parsed = logoutClaims.safeParse(payload)
  if (!parsed.success) return undefined
  const { iss: issuer, iat: issuedAt, sid, sub } = parsed.data
  // With both claims, the notice concerns that session only.
  if (sid) return { scope: 'session', issuer, sid, issuedAt }
  return sub ? { scope: 'account', issuer, subject: sub, issuedAt } : undefined
}

async function logoutToken(request: Request) {
  if (request.method !== 'POST') return
  // An unreadable or differently encoded body is an invalid request.
  const form = await request.formData().catch(() => undefined)
  const [token, ...others] = form?.getAll('logout_token') ?? []
  return typeof token === 'string' && others.length === 0 ? token : undefined
}

const answer = (status: number) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } })

/**
 * Receives OpenID Connect Back-Channel Logout notices. Importing this entry requires the
 * `openid-client` and `jose` peers.
 */
export function createOidcLogoutReceiver(options: OidcLogoutReceiverOptions): OidcLogoutReceiver {
  const { issuer, clientId, fetch, now = Date.now } = options
  httpsUrl('issuer', issuer)
  if (!clientId) throw new Error('@kit/auth: OIDC clientId is required')

  /** The issuer's signing keys as of this request, so a rotated key is known and a removed one is not. */
  async function issuerKeys() {
    const config = await discoverIssuer(issuer, clientId, None(), fetch)
    const metadata = config.serverMetadata()
    const keys = createRemoteJWKSet(httpsUrl('jwks_uri', metadata.jwks_uri ?? ''), {
      timeoutDuration: ISSUER_TIMEOUT_S * 1000,
      ...(fetch
        ? {
            [jwksFetch]: (url, init) =>
              fetch(url, {
                ...init,
                headers: Object.fromEntries(init.headers),
                body: undefined,
              }),
          }
        : {}),
    })
    await keys.reload()
    // The same algorithms as the client accepts for ID tokens.
    return { keys, algorithms: metadata.id_token_signing_alg_values_supported ?? ['RS256'] }
  }

  return {
    async receive(request, apply) {
      const token = await logoutToken(request)
      if (!token) return answer(400)
      let trusted: Awaited<ReturnType<typeof issuerKeys>>
      try {
        trusted = await issuerKeys()
      } catch {
        return answer(503)
      }
      let notice: OidcLogoutNotice | undefined
      try {
        const { payload } = await jwtVerify(token, trusted.keys, {
          algorithms: trusted.algorithms,
          issuer,
          audience: clientId,
          requiredClaims: ['iat', 'exp', 'jti'],
          clockTolerance: CLOCK_TOLERANCE_S,
          currentDate: new Date(now()),
        })
        notice = toNotice(payload)
      } catch {
        // Every library error here means the token failed a check: its keys are already loaded.
        return answer(400)
      }
      if (!notice) return answer(400)
      await apply(notice)
      return answer(200)
    },
  }
}
