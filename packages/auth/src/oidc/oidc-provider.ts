import { defineRequestState, getBetterAuthVersion } from '@better-auth/core/context'
import { oauthProvider } from '@better-auth/oauth-provider'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { jwt } from 'better-auth/plugins'
import type { KitBetterAuth } from '../better-auth-factory'
import { authenticateClient, hasSigningKey } from './oidc-client-authentication'
import type { OidcProviderConfig } from './oidc-config'
import { createOidcFreshLoginPolicy } from './oidc-fresh-login-policy'
import { createOidcLogoutPlugin } from './oidc-logout'
import { rejectOidcSignupPrompt, withOidcPromptPolicy } from './oidc-prompt-create'

export { endOidcUserSessions } from './oidc-logout'

type OidcClaimUser = { id: string; email: string; emailVerified: boolean; name: string }

export type OidcProviderOptions = {
  loginPage: string
  consentPage?: string
  claims?: (input: {
    user: OidcClaimUser
  }) => Promise<Record<string, unknown>> | Record<string, unknown>
  /** Bind to the execution context of the request that created the auth instance. */
  waitUntil: (promise: Promise<unknown>) => void
}

const protectedClaims = (
  'iss sub aud exp nbf iat jti auth_time nonce acr amr azp sid at_hash c_hash s_hash ' +
  'email email_verified name picture given_name family_name middle_name nickname ' +
  'preferred_username profile website gender birthdate zoneinfo locale phone_number ' +
  'phone_number_verified address updated_at client_id scope cnf events token_type ' +
  '__proto__ constructor'
).split(' ')

const reservedResponseParams = ['code', 'state', 'iss', 'error', 'error_description', 'error_uri']

function hasSafeOidcResponseQuery(uri: string) {
  const query = URL.parse(uri)?.searchParams
  return query !== undefined && !reservedResponseParams.some((key) => query.has(key))
}

/** Separate entry point keeps the provider peer out of the default factory import. */
export function createOidcProvider(options: OidcProviderOptions): OidcProviderConfig {
  // Read when created: the factory composes the provider later, on the first use of its handle.
  const { loginPage, consentPage = loginPage } = options
  return {
    waitUntil: options.waitUntil,
    requestChecks: { authenticateClient, hasSigningKey },
    compose: (isActive, database) => {
      const freshness = createOidcFreshLoginPolicy(database, loginPage)
      const userInfoScopes = defineRequestState<string[] | undefined>(() => undefined)
      const assertActive = async (userId: string) => {
        let active = false
        try {
          active = await isActive(userId)
        } catch {
          // Unreadable account state is not authorization.
        }
        if (!active) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
      }
      const userClaims = async (user: OidcClaimUser, scopes: string[]) => {
        const custom = options.claims ? await options.claims({ user }) : {}
        const safe = Object.fromEntries(
          Object.entries(custom).filter(([key]) => !protectedClaims.includes(key)),
        )
        return {
          ...safe,
          ...(scopes.includes('email')
            ? { email: user.email, email_verified: user.emailVerified }
            : {}),
          ...(scopes.includes('profile') ? { name: user.name } : {}),
        }
      }
      const plugins: BetterAuthPlugin[] = [
        {
          id: 'kit-oidc-policy',
          hooks: {
            before: [
              rejectOidcSignupPrompt,
              {
                matcher: (ctx) => ctx.path === '/oauth2/token',
                handler: createAuthMiddleware(async (ctx) => {
                  if (ctx.body?.resource !== undefined) {
                    throw new APIError('BAD_REQUEST', {
                      error: 'invalid_target',
                      error_description: 'resource indicators are not supported',
                    })
                  }
                }),
              },
            ],
            after: [
              {
                matcher: (ctx) => ctx.path === '/oauth2/userinfo',
                handler: createAuthMiddleware(async (ctx) => {
                  const result = ctx.context.returned
                  if (
                    !result ||
                    typeof result !== 'object' ||
                    result instanceof Response ||
                    result instanceof Error
                  )
                    return
                  const scopes = await userInfoScopes.get()
                  if (!scopes) {
                    throw new APIError('INTERNAL_SERVER_ERROR', {
                      message: 'Missing UserInfo scopes',
                    })
                  }
                  const {
                    picture: _picture,
                    given_name: _given,
                    family_name: _family,
                    ...safe
                  } = result as Record<string, unknown>
                  if (!scopes.includes('email')) {
                    delete safe.email
                    delete safe.email_verified
                  }
                  if (!scopes.includes('profile')) delete safe.name
                  return ctx.json(safe)
                }),
              },
            ],
          },
        },
        freshness.preflight,
        // OpenID Connect Core §15.1 requires RS256 support; the JWT plugin defaults to EdDSA.
        jwt({ jwks: { keyPairConfig: { alg: 'RS256' } }, disableSettingJwtHeader: true }),
        withOidcPromptPolicy(
          oauthProvider({
            loginPage,
            consentPage,
            scopes: ['openid', 'email', 'profile'],
            grantTypes: ['authorization_code'],
            allowDynamicClientRegistration: false,
            validateRedirectUri: (uri, _registered, matches) =>
              matches && hasSafeOidcResponseQuery(uri),
            advertisedMetadata: {
              claims_supported: [
                'iss',
                'sub',
                'aud',
                'exp',
                'iat',
                'auth_time',
                'nonce',
                'acr',
                'sid',
                'at_hash',
                'email',
                'email_verified',
                'name',
              ],
            },
            customTokenResponseFields: async ({ user, scopes, verificationValue }) => {
              if (!user) throw new APIError('UNAUTHORIZED', { message: 'Unauthorized' })
              await assertActive(user.id)
              if (!scopes.includes('openid'))
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_scope',
                  error_description: 'openid scope is required',
                })
              if (!verificationValue || verificationValue.query.claims !== undefined) {
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_request',
                  error_description: 'claims requests are not supported',
                })
              }
              if (
                verificationValue.resource?.length ||
                verificationValue.query.resource !== undefined
              ) {
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_target',
                  error_description: 'resource indicators are not supported',
                })
              }
              return {}
            },
            customAccessTokenClaims: ({ resources }) => {
              // The provider also invokes this when validating opaque tokens.
              if (resources?.length) {
                throw new APIError('BAD_REQUEST', {
                  error: 'invalid_target',
                  error_description: 'resource indicators are not supported',
                })
              }
              return {}
            },
            customIdTokenClaims: ({ user, scopes }) => userClaims(user, scopes),
            customUserInfoClaims: async ({ user, scopes }) => {
              await assertActive(user.id)
              await userInfoScopes.set(scopes)
              return userClaims(user, scopes)
            },
          }),
          freshness.capture,
        ),
        freshness.enforcement,
        {
          id: 'kit-oidc-version',
          init: (ctx) => {
            const pinned = '1.7.30'
            // Better Auth 1.7.30 depends on better-call exactly 1.4.6.
            // better-call exposes no runtime version; dependency overrides must preserve that pin.
            if (
              ctx.version !== pinned ||
              getBetterAuthVersion() !== pinned ||
              ctx.options.plugins?.find((plugin) => plugin.id === 'jwt')?.version !== pinned ||
              ctx.options.plugins?.find((plugin) => plugin.id === 'oauth-provider')?.version !==
                pinned
            ) {
              throw new Error(
                'The Kit OIDC provider requires Better Auth, core and oauth-provider 1.7.30',
              )
            }
          },
        },
        createOidcLogoutPlugin(),
      ]
      return { plugins, protectResponse: freshness.protectResponse }
    },
  }
}

type AdminClientApi = {
  adminCreateOAuthClient: (input: {
    headers: Headers
    body: {
      redirect_uris: string[]
      client_name?: string
      scope: string
      token_endpoint_auth_method: 'client_secret_basic'
      application_type: 'web'
      grant_types: ['authorization_code']
      response_types: ['code']
      require_pkce: true
      skip_consent: boolean
      enable_end_session: true
      post_logout_redirect_uris?: string[]
      backchannel_logout_uri?: string
    }
  }) => Promise<{ client_id: string; client_secret?: string | null }>
}

/** The calling route must authorize the administrator and validate its Origin. */
export async function registerOidcClient(
  auth: KitBetterAuth,
  input: {
    headers: Headers
    redirectUris: string[]
    name?: string
    firstParty: boolean
    scopes?: string[]
    postLogoutRedirectUris?: string[]
    backchannelLogoutUri?: string
  },
) {
  const scopes = input.scopes ?? ['openid', 'email', 'profile']
  if (!scopes.includes('openid')) {
    throw new APIError('BAD_REQUEST', {
      error: 'invalid_scope',
      error_description: 'openid scope is required',
    })
  }
  if (!input.redirectUris.every(hasSafeOidcResponseQuery)) {
    throw new APIError('BAD_REQUEST', {
      error: 'invalid_redirect_uri',
      error_description: 'redirect URI must be absolute and omit OAuth response query parameters',
    })
  }
  const api = auth.api as unknown as AdminClientApi
  return api.adminCreateOAuthClient({
    headers: input.headers,
    body: {
      redirect_uris: input.redirectUris,
      client_name: input.name,
      scope: scopes.join(' '),
      token_endpoint_auth_method: 'client_secret_basic',
      application_type: 'web',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      require_pkce: true,
      skip_consent: input.firstParty,
      enable_end_session: true,
      post_logout_redirect_uris: input.postLogoutRedirectUris,
      backchannel_logout_uri: input.backchannelLogoutUri,
    },
  })
}
