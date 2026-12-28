import { isLoopbackHost, parseUniqueCookie } from '@kit/core'
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto'
import {
  AuthorizationResponseError,
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  ClientError,
  ClientSecretBasic,
  type CustomFetch,
  calculatePKCECodeChallenge,
  customFetch,
  discovery,
  enableNonRepudiationChecks,
  type IDToken,
  ResponseBodyError,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
  WWWAuthenticateChallengeError,
} from 'openid-client'
import * as z from 'zod'
import { callerTargetLeavesOrigin } from '../policy/redirect-targets'

const ATTEMPT_TTL_MS = 10 * 60 * 1000
/** Outlives the attempt so that an expired one is recognized and keeps its destination. */
const COOKIE_MAX_AGE_S = 60 * 60
/** Keeps the sealed cookie, twice the size of its content, under the 4096-byte browser limit. */
const RETURN_TO_MAX_LENGTH = 1024
const ISSUER_TIMEOUT_S = 10

const attemptSchema = z.object({
  state: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  returnTo: z.string(),
  expiresAt: z.number(),
})
type Attempt = z.infer<typeof attemptSchema>

export type OidcClientOptions = {
  /** Exact issuer identifier. Discovery and ID tokens naming another issuer are refused. */
  issuer: string
  clientId: string
  /** Sent only to the issuer's token endpoint, with `client_secret_basic`. */
  clientSecret: string
  /** The exact redirect URI registered at the issuer, without query or fragment. */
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
}

/** Identify a person by `issuer` and `subject` together; every other claim can change. */
export type OidcIdentity = { issuer: string; subject: string; claims: IDToken }

export type OidcSignInResult =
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
      /** Protocol or library error code, safe to log. */
      code?: string
    }

export type OidcClient = {
  /** Redirects to the issuer with fresh state, nonce and PKCE verifier. */
  start: (returnTo?: string | null) => Promise<Response>
  /**
   * Validates the callback and hands the outcome to the App policy, whose response is returned
   * with the attempt cleared. The Kit creates no User, session or grant.
   */
  complete: (
    request: Request,
    policy: (result: OidcSignInResult) => Response | Promise<Response>,
  ) => Promise<Response>
}

function secureUrl(name: string, value: string) {
  const url = URL.parse(value)
  const secure =
    url?.protocol === 'https:' || (url?.protocol === 'http:' && isLoopbackHost(url.hostname))
  if (!(url && secure) || url.username || url.password || /[?#]/.test(value)) {
    throw new Error(
      `@kit/auth: OIDC ${name} must be an https URL (http on loopback) without credentials, query or fragment`,
    )
  }
  return url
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
  const { clientId, clientSecret, allowReturnTo } = options
  const issuer = secureUrl('issuer', options.issuer)
  const callback = secureUrl('callbackUrl', options.callbackUrl)
  const scopes = options.scopes ?? ['openid', 'email', 'profile']
  if (!(clientId && clientSecret))
    throw new Error('@kit/auth: OIDC client credentials are required')
  if (options.secret.length < 32) {
    throw new Error('@kit/auth: OIDC client secret for sealing must have at least 32 characters')
  }
  if (!scopes.includes('openid')) throw new Error('@kit/auth: OIDC scopes must include openid')

  const secure = callback.protocol === 'https:'
  const cookieName = `${secure ? '__Host-' : ''}kit-oidc-attempt`
  const cookieAttributes = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
  // Another client, issuer or callback derives another key, so it cannot open this attempt.
  const key = JSON.stringify([
    'kit-oidc-attempt',
    issuer.href,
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

  function issuerConfiguration() {
    return discovery(issuer, clientId, undefined, ClientSecretBasic(clientSecret), {
      timeout: ISSUER_TIMEOUT_S,
      execute: [
        enableNonRepudiationChecks,
        ...(issuer.protocol === 'http:' ? [allowInsecureRequests] : []),
      ],
      ...(options.fetch ? { [customFetch]: options.fetch } : {}),
    })
  }

  async function readAttempt(request: Request): Promise<Attempt | undefined> {
    const sealed = parseUniqueCookie(request.headers.get('cookie'), cookieName)
    if (!sealed) return undefined
    try {
      return attemptSchema.parse(JSON.parse(await symmetricDecrypt({ key, data: sealed })))
    } catch {
      // Tampered, or sealed for another client or with a retired secret.
      return undefined
    }
  }

  async function verify(request: Request): Promise<OidcSignInResult> {
    const { search, searchParams } = new URL(request.url)
    const attempt = request.method === 'GET' ? await readAttempt(request) : undefined
    const states = searchParams.getAll('state')
    if (!attempt || states.length !== 1 || states[0] !== attempt.state) {
      return { status: 'mismatched', returnTo: defaultReturnTo }
    }
    const { returnTo } = attempt
    if (attempt.expiresAt <= Date.now()) return { status: 'expired', returnTo }
    try {
      // The registered callback, not the request URL, is the redirect URI sent to the issuer.
      const response = new URL(callback)
      response.search = search
      const tokens = await authorizationCodeGrant(await issuerConfiguration(), response, {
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

  return {
    async start(returnTo) {
      const requested = returnTo ? localDestination(returnTo) : undefined
      const attempt: Attempt = {
        state: randomState(),
        nonce: randomNonce(),
        verifier: randomPKCECodeVerifier(),
        returnTo: requested && allowReturnTo(requested.url) ? requested.path : defaultReturnTo,
        expiresAt: Date.now() + ATTEMPT_TTL_MS,
      }
      let location: URL
      try {
        location = buildAuthorizationUrl(await issuerConfiguration(), {
          redirect_uri: callback.href,
          scope: scopes.join(' '),
          state: attempt.state,
          nonce: attempt.nonce,
          code_challenge: await calculatePKCECodeChallenge(attempt.verifier),
          code_challenge_method: 'S256',
        })
      } catch (error) {
        throw new Error(
          `@kit/auth: OIDC sign-in could not start (${errorCode(error) ?? 'unknown'})`,
        )
      }
      const sealed = await symmetricEncrypt({ key, data: JSON.stringify(attempt) })
      return new Response(null, {
        status: 302,
        headers: {
          location: location.href,
          'cache-control': 'no-store',
          'set-cookie': `${cookieName}=${sealed}; Max-Age=${COOKIE_MAX_AGE_S}; ${cookieAttributes}`,
        },
      })
    },

    async complete(request, policy) {
      const result = await verify(request)
      const answer = await policy(result)
      const response = new Response(answer.body, answer)
      response.headers.set('cache-control', 'no-store')
      response.headers.set('referrer-policy', 'no-referrer')
      // A forged callback must not end the attempt in progress in the same browser.
      if (result.status !== 'mismatched') {
        response.headers.append('set-cookie', `${cookieName}=; Max-Age=0; ${cookieAttributes}`)
      }
      return response
    },
  }
}
