import { parseUniqueCookie } from '@kit/core'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import {
  AuthorizationResponseError,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  ClientError,
  ClientSecretBasic,
  type CustomFetch,
  calculatePKCECodeChallenge,
  type IDToken,
  ResponseBodyError,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  WWWAuthenticateChallengeError,
} from 'openid-client'
import * as z from 'zod'
import { callerTargetLeavesOrigin } from '../policy/redirect-targets'
import { discoverIssuer, httpsUrl } from './oidc-issuer'

const ATTEMPT_TTL_MS = 10 * 60 * 1000
/** Outlives the attempt so that an expired one is recognized and keeps its destination. */
const COOKIE_MAX_AGE_S = 60 * 60
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; SameSite=Lax; Secure'
/** One cookie per attempt: no other tab, App on this hostname or late callback can replace it. */
const attemptCookie = (state: string) => `__Host-kit-oidc-${state}`
/** Keeps the sealed cookie, twice the size of its content, under the 4096-byte browser limit. */
const RETURN_TO_MAX_LENGTH = 1024

const attemptSchema = z.object({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  returnTo: z.string(),
  expiresAt: z.number(),
  revalidation: z.object({ sessionId: z.string(), requestedAt: z.number() }).optional(),
})
type Attempt = z.infer<typeof attemptSchema>

export type OidcClientOptions = {
  /** Exact HTTPS issuer identifier. Discovery or an ID token naming another issuer is refused. */
  issuer: string
  clientId: string
  /** Sent only to the issuer's token endpoint, with `client_secret_basic`. */
  clientSecret: string
  /** The exact HTTPS redirect URI registered at the issuer, without query or fragment. */
  callbackUrl: string
  /** App secret of at least 32 characters that seals the attempt cookie. */
  secret: string
  /** Decides which local destinations a sign-in may return to; others become `defaultReturnTo`. */
  allowReturnTo: (destination: URL) => boolean
  /** Local path used without an allowed destination. Defaults to `/`. */
  defaultReturnTo?: string
  /** Must include `openid`. Defaults to `openid email profile`. */
  scopes?: string[]
  /** Reaches the issuer another way, such as a service binding. Defaults to the global `fetch`. */
  fetch?: CustomFetch
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number
}

/** Identify a person by `issuer` and `subject` together; every other claim can change. */
export type OidcIdentity = { issuer: string; subject: string; claims: IDToken }

/** Present when the attempt came from `revalidate`: settle it instead of signing in. */
export type OidcRevalidation = {
  sessionId: string
  /** When the App asked, so holding a response back gains no freshness. Epoch milliseconds. */
  requestedAt: number
}

export type OidcSignInResult = { revalidation?: OidcRevalidation } & (
  | { status: 'verified'; identity: OidcIdentity; returnTo: string }
  | {
      /**
       * `mismatched`: no attempt of this browser matches, including a reused callback.
       * `expired`: the attempt matched but is too old.
       * `cancelled`: the issuer reported `access_denied`.
       * `failed`: the issuer refused, could not be reached or returned an invalid response.
       */
      status: 'mismatched' | 'expired' | 'cancelled' | 'failed'
      /** Destination to pass to a new `start`. */
      returnTo: string
      /** Single-word protocol or library error code, never a message. */
      code?: string
    }
)

export type OidcClient = {
  /**
   * Redirects to the issuer with fresh state, nonce and PKCE verifier. `reauthenticate` asks the
   * issuer to authenticate the person again even if its own session is open (`prompt=login`).
   */
  start: (returnTo?: string | null, options?: { reauthenticate?: boolean }) => Promise<Response>
  /**
   * Asks the issuer, without any page (`prompt=none`), whether the browser still holds the session
   * behind an App session. The callback goes through `complete`, with `revalidation` set.
   * `unavailable` means the issuer cannot be reached; nothing changed.
   */
  revalidate: (input: {
    sessionId: string
    returnTo?: string | null
  }) => Promise<
    { status: 'redirect'; response: Response } | { status: 'unavailable'; code?: string }
  >
  /**
   * Validates the callback and hands the outcome to the App policy, whose response is returned
   * with the attempt cleared. The Kit creates no User, session or grant.
   */
  complete: (
    request: Request,
    policy: (result: OidcSignInResult) => Response | Promise<Response>,
  ) => Promise<Response>
}

/** Library errors carry responses, claims and tokens: only a short code leaves this module. */
function errorCode(error: unknown) {
  const refused = error instanceof AuthorizationResponseError || error instanceof ResponseBodyError
  const known = error instanceof ClientError || error instanceof WWWAuthenticateChallengeError
  const code = refused ? error.error : known ? error.code : undefined
  return code !== undefined && /^\w{1,64}$/.test(code) ? code : undefined
}

/** Optional confidential OpenID client. Importing this entry requires the `openid-client` peer. */
export function createOidcClient(options: OidcClientOptions): OidcClient {
  const { clientId, clientSecret, allowReturnTo, now = Date.now } = options
  httpsUrl('issuer', options.issuer)
  const callback = httpsUrl('callbackUrl', options.callbackUrl)
  // Issuers compare redirect URIs as strings, and the library sends the normalized spelling.
  if (callback.href !== options.callbackUrl) {
    throw new Error(`@kit/auth: OIDC callbackUrl must be registered and set as ${callback.href}`)
  }
  const scopes = options.scopes ?? ['openid', 'email', 'profile']
  if (!(clientId && clientSecret))
    throw new Error('@kit/auth: OIDC client credentials are required')
  if (options.secret.length < 32) {
    throw new Error('@kit/auth: OIDC client secret for sealing must have at least 32 characters')
  }
  if (!scopes.includes('openid')) throw new Error('@kit/auth: OIDC scopes must include openid')

  // Another client, issuer or callback derives another key, so it cannot open this attempt.
  const key = JSON.stringify([
    'kit-oidc-attempt',
    options.issuer,
    clientId,
    callback.href,
    options.secret,
  ])

  function localDestination(target: string) {
    if (!target.startsWith('/') || callerTargetLeavesOrigin(target)) return
    const url = new URL(target, callback)
    const path = `${url.pathname}${url.search}${url.hash}`
    return JSON.stringify(path).length <= RETURN_TO_MAX_LENGTH ? { url, path } : undefined
  }

  const defaultReturnTo = localDestination(options.defaultReturnTo ?? '/')?.path ?? ''
  if (!defaultReturnTo) {
    throw new Error('@kit/auth: OIDC defaultReturnTo must be a local path')
  }

  const issuerConfiguration = () =>
    discoverIssuer(options.issuer, clientId, ClientSecretBasic(clientSecret), options.fetch)

  /** The attempt this browser started for this client, when the callback answers it. */
  async function readAttempt(request: Request, url: URL): Promise<Attempt | undefined> {
    const [state, ...others] = url.searchParams.getAll('state')
    const received = `${url.origin}${url.pathname}`
    if (request.method !== 'GET' || received !== callback.href || !state || others.length > 0) {
      return undefined
    }
    const sealed = parseUniqueCookie(request.headers.get('cookie'), attemptCookie(state))
    if (!sealed) return undefined
    try {
      const attempt = attemptSchema.parse(JSON.parse(await symmetricDecrypt({ key, data: sealed })))
      return attempt.state === state ? attempt : undefined
    } catch {
      // Tampered, or sealed for another client or with a retired secret.
      return undefined
    }
  }

  async function verify(attempt: Attempt, url: URL): Promise<OidcSignInResult> {
    const { returnTo } = attempt
    if (attempt.expiresAt <= now()) return { status: 'expired', returnTo }
    try {
      const tokens = await authorizationCodeGrant(await issuerConfiguration(), url, {
        expectedState: attempt.state,
        expectedNonce: attempt.nonce,
        pkceCodeVerifier: attempt.verifier,
        idTokenExpected: true,
      })
      const claims = tokens.claims()
      if (!claims) return { status: 'failed', returnTo }
      return {
        status: 'verified',
        identity: { issuer: claims.iss, subject: claims.sub, claims },
        returnTo,
      }
    } catch (error) {
      const code = errorCode(error)
      const cancelled = error instanceof AuthorizationResponseError && code === 'access_denied'
      return { status: cancelled ? 'cancelled' : 'failed', returnTo, code }
    }
  }

  /** Rejects with a library error when the issuer cannot be reached. */
  async function begin(
    returnTo: string | null | undefined,
    { sessionId, prompt }: { sessionId?: string; prompt?: 'none' | 'login' },
  ) {
    const requested = returnTo ? localDestination(returnTo) : undefined
    const requestedAt = now()
    const attempt: Attempt = {
      state: randomState(),
      nonce: randomNonce(),
      verifier: randomPKCECodeVerifier(),
      returnTo: requested && allowReturnTo(requested.url) ? requested.path : defaultReturnTo,
      expiresAt: requestedAt + ATTEMPT_TTL_MS,
      ...(sessionId === undefined ? {} : { revalidation: { sessionId, requestedAt } }),
    }
    const location = buildAuthorizationUrl(await issuerConfiguration(), {
      redirect_uri: callback.href,
      scope: scopes.join(' '),
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: await calculatePKCECodeChallenge(attempt.verifier),
      code_challenge_method: 'S256',
      ...(prompt ? { prompt } : {}),
    })
    const sealed = await symmetricEncrypt({ key, data: JSON.stringify(attempt) })
    return new Response(null, {
      status: 302,
      headers: {
        location: location.href,
        'cache-control': 'no-store',
        'set-cookie': `${attemptCookie(attempt.state)}=${sealed}; Max-Age=${COOKIE_MAX_AGE_S}; ${COOKIE_ATTRIBUTES}`,
      },
    })
  }

  return {
    async start(returnTo, { reauthenticate } = {}) {
      try {
        return await begin(returnTo, reauthenticate ? { prompt: 'login' } : {})
      } catch (error) {
        throw new Error(
          `@kit/auth: OIDC sign-in could not start (${errorCode(error) ?? 'unknown'})`,
        )
      }
    },

    async revalidate({ sessionId, returnTo }) {
      try {
        return {
          status: 'redirect',
          response: await begin(returnTo, { sessionId, prompt: 'none' }),
        }
      } catch (error) {
        return { status: 'unavailable', code: errorCode(error) }
      }
    },

    async complete(request, policy) {
      const url = new URL(request.url)
      const attempt = await readAttempt(request, url)
      const answer = await policy(
        attempt
          ? {
              ...(await verify(attempt, url)),
              ...(attempt.revalidation ? { revalidation: attempt.revalidation } : {}),
            }
          : { status: 'mismatched', returnTo: defaultReturnTo },
      )
      const response = new Response(answer.body, answer)
      response.headers.set('cache-control', 'no-store')
      response.headers.set('referrer-policy', 'no-referrer')
      if (attempt) {
        response.headers.append(
          'set-cookie',
          `${attemptCookie(attempt.state)}=; Max-Age=0; ${COOKIE_ATTRIBUTES}`,
        )
      }
      return response
    },
  }
}
