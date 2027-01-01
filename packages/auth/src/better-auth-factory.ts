/**
 * Per-request Better Auth factory (CF Workers pattern, ADR-0002 + ADR-0008 D6).
 * Products import this — they do not copy `example-api/src/lib/better-auth.ts`.
 *
 * Configuration is checked when the factory is called; the Better Auth instance is built on its
 * first use, so a request that only reads the session cookie issuer never constructs it.
 */
import type { KitD1Database } from '@kit/db'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
// The minimal initializer leaves out Kysely and its migration runner; the factory supplies Drizzle.
import { betterAuth } from 'better-auth/minimal'
import { magicLink } from 'better-auth/plugins'
import { drizzle } from 'drizzle-orm/d1'
import {
  type AuthEmailOptions,
  assertEmailConfig,
  createResetPasswordSender,
  MAGIC_LINK_EXPIRES_IN_SEC,
  RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC,
  sendMagicLinkMail,
} from './auth-email'
import { BA_BASE_PATH } from './better-auth-base-path'
import { assertAuthSecret, assertTrustedOrigins } from './better-auth-env'
import type { BetterAuthLike } from './better-auth-port'
import type { BetterAuthTables } from './better-auth-schema'
import { apiErrorOptions, authenticationLinkOrigins } from './better-auth-urls'
import { authSchema, readCallOptions } from './construction/call-options'
import { lazily, onFirstUse } from './construction/on-first-use'
import { createSafeHandler } from './construction/safe-handler'
import { sessionCookieName } from './cookie-name'
import { createFirstSessionAfterHook, type FirstSessionHandler } from './first-session-hook'
import { createGoogleAdmission } from './google/admission'
import {
  type GoogleSignInOptions,
  googleAccountHooks,
  googleConfiguration,
  googleRedirectOnlyPlugin,
} from './google/sign-in'
import { logBetterAuthEvent } from './logging/better-auth-logger'
import {
  composeLoginAddresses,
  type LoginAddressesOption,
  loginAddressesOptIn,
} from './login-addresses/composition'
import { type OidcProviderConfig, providerComposition } from './oidc/oidc-config'
import { registerLogoutD1 } from './oidc/oidc-logout-planning'
import { oidcSignInPlugin } from './oidc/oidc-sign-in'
import { createKitOrganizationPlugin } from './org-plugin'
import { type PasskeysConfig, passkeysComposition } from './passkeys/passkeys-config'
import {
  createSessionAccountGuard,
  withoutInactiveSession,
} from './policy/better-auth-session-guard'
import { recordOidcProvider } from './policy/oidc-request-budget'
import { disablePasswordRoutes, isDisabledPasswordRoute } from './policy/password-routes'
import { keepRelativeRedirectsOnOrigin, redirectTargetPolicy } from './policy/redirect-targets'
import { createSessionGeneration } from './policy/session-generation'
import { isAccountActive } from './repos/account-state'
import { recordSessionCookie } from './request/effective-session-cookie'
import { hashVerificationIdentifier } from './verification-identifier'

/**
 * Hono context surface for BA instance (handler + session API).
 * Structural type — avoids TS2742 when plugins (magicLink) pull non-portable zod paths
 * into `ReturnType<typeof createBetterAuth>` under declaration emit.
 */
export type KitBetterAuth = BetterAuthLike & {
  handler: (request: Request) => Response | Promise<Response>
}

export type BetterAuthDatabase = KitD1Database
export type CreateBetterAuthOpts = {
  /** `@kit/db` `KitD1Database` binding (or test double). */
  database: BetterAuthDatabase
  secret: string
  baseURL: string
  trustedOrigins: string[]
  /** Loopback origins allowed only for explicit development|test adapters. Default false. */
  allowLoopbackOrigins?: boolean
  /**
   * When true, `baseURL` may be the request Host (dev without BETTER_AUTH_URL).
   * Token href allowlist is then `trustedOrigins` only — a poisoned Host cannot
   * self-allowlist. Default false: pin `baseURL` origin into the allowlist.
   */
  requestDerivedBaseURL?: boolean
  schema?: BetterAuthTables
  cookieName?: string
  /**
   * Default true (staging/production): every auth cookie is `__Host-` (Secure, Path=/, no Domain),
   * so a sibling subdomain cannot set or shadow it. False only for plain-http dev/test.
   */
  useSecureCookies?: boolean
  allowPublicSignup?: boolean
  /** Disable native password authentication routes. Default false. */
  disablePasswordAuth?: boolean
  google?: GoogleSignInOptions
  /** Absolute trusted App login URL for Google errors when OAuth state cannot supply one. */
  googleErrorURL?: string
  /** Product typically wires audit `tryFirstLogin`. Omit if audit module is not mounted. */
  onFirstSession?: FirstSessionHandler
  magicLinkExpiresIn?: number
  resetPasswordTokenExpiresIn?: number
  /** Only for explicit development|test placeholders — never production. */
  allowKitPlaceholderSecret?: boolean
  /** Opt-in provider composition, created by the separate @kit/auth/oidc-provider entry. */
  oidcProvider?: OidcProviderConfig
  /**
   * Lets server code open a session for a bound OpenID subject (ADR-0036). Default false.
   * Requires the `oidc_subjects` schema set. `'tracked'` also records the issuer session behind
   * each one, for revalidation and logout notices (ADR-0037), and requires `oidc_sessions`.
   * `'tracked-auth-time'` also records when the person authenticated at the issuer, for
   * `authenticationLifetimeMs`, and requires `oidc_session_auth_time` as well.
   */
  oidcSignIn?: boolean | 'tracked' | 'tracked-auth-time'
  /**
   * Verified login addresses (ADR-0031), on only with `enabled: true`: the whole lifecycle at once.
   * Requires `emailPort`, `emailConfig` and the `login_addresses` schema set.
   */
  loginAddresses?: LoginAddressesOption
  /**
   * Opt-in passkeys for existing Users (ADR-0038), created by the separate @kit/auth/passkeys
   * entry. Requires the `passkeys` schema set.
   */
  passkeys?: PasskeysConfig
} & AuthEmailOptions

export function createBetterAuth(input: CreateBetterAuthOpts): KitBetterAuth {
  const opts = readCallOptions(input)
  assertAuthSecret('BETTER_AUTH_SECRET', opts.secret, {
    allowKitPlaceholder: opts.allowKitPlaceholderSecret,
  })
  const trustedOrigins = assertTrustedOrigins(opts.trustedOrigins, {
    allowLoopback: opts.allowLoopbackOrigins === true,
  })
  const cookieName = sessionCookieName({ name: opts.cookieName })
  const secure = opts.useSecureCookies ?? true
  // Better Auth's own secure switch prefixes `__Secure-`, which a sibling subdomain can still set
  // with `Domain=<registrable domain>`. The Kit names every auth cookie `__Host-` itself instead.
  const hostPrefix = secure ? '__Host-' : ''
  const sessionCookie = `${hostPrefix}${cookieName}`
  const publicSignup = opts.allowPublicSignup ?? false
  const { emailPort, emailConfig } = opts
  assertEmailConfig(emailPort, emailConfig)
  const loginAddresses = loginAddressesOptIn(opts.loginAddresses, emailPort, emailConfig)
  // Better Auth treats falsy overrides as unset when issuing tokens.
  const magicLinkExpiresIn = opts.magicLinkExpiresIn || MAGIC_LINK_EXPIRES_IN_SEC
  const resetPasswordTokenExpiresIn =
    opts.resetPasswordTokenExpiresIn || RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC
  const tokenHref = {
    allowedOrigins: authenticationLinkOrigins(opts, trustedOrigins),
    allowLoopbackHttp: opts.allowLoopbackOrigins === true,
  }
  const google = opts.google !== undefined
  const onAPIError = apiErrorOptions(google, trustedOrigins, opts.googleErrorURL)
  const schema = authSchema(opts)
  // drizzle-orm/d1 names the workers `D1Database` type; the public contract is `@kit/db` `KitD1Database`.
  const store = lazily(() => drizzle(opts.database as never, { schema }))
  const passkeys = passkeysComposition(opts.passkeys, trustedOrigins, store)
  const googleAdmission = createGoogleAdmission(opts.google?.admit)
  const googleOptions = googleConfiguration(
    opts.google,
    store,
    schema,
    publicSignup,
    googleAdmission,
    loginAddresses !== undefined,
  )
  const trackedSignIn =
    opts.oidcSignIn === 'tracked-auth-time' ? opts.oidcSignIn : opts.oidcSignIn === 'tracked'
  const auth = onFirstUse((): KitBetterAuth => {
    const db = store()
    const addresses =
      loginAddresses && composeLoginAddresses(loginAddresses, { db, tokenHref, google })
    const generation = createSessionGeneration(db, schema, google, addresses?.addressHolder)
    const provider = providerComposition(
      opts.oidcProvider,
      (id) => isAccountActive(db, id, schema.user),
      opts.database,
    )
    const instance = betterAuth({
      baseURL: opts.baseURL,
      basePath: BA_BASE_PATH,
      disabledPaths: provider.disabledPaths,
      // Leave Better Auth's default warn threshold intact; its messages and args are untrusted.
      logger: { log: logBetterAuthEvent },
      // Better Call otherwise logs the raw non-API error after Better Auth's logger returns.
      onAPIError,
      // The kit throttles in front, on D1 (`@kit/auth/repos/ba-throttle`). Better Auth's own limiter
      // is memory per isolate, keyed `ip|path`, and on only when NODE_ENV is 'production': pinned off.
      rateLimit: { enabled: false },
      secret: opts.secret,
      session: {
        cookieCache: { enabled: false },
        additionalFields: {
          credentialGeneration: { type: 'number', required: false, input: false, returned: false },
        },
      },
      database: ((options) => {
        const adapter = drizzleAdapter(db, { provider: 'sqlite', schema })(options)
        // Logout planning sees every stored session; Better Auth reads only current ones.
        const persisted = { ...adapter }
        const guarded = generation.protect(adapter)
        googleAdmission?.protect(guarded, db, schema)
        passkeys.protect(guarded)
        return registerLogoutD1(guarded, opts.database, persisted)
      }) as ReturnType<typeof drizzleAdapter>,
      hooks: { before: createSessionAccountGuard(db, schema, generation) },
      databaseHooks: {
        account: google ? googleAccountHooks : undefined,
        session: {
          create: {
            before: generation.stamp,
            after: createFirstSessionAfterHook(opts.onFirstSession),
          },
        },
      },
      verification: { storeIdentifier: { hash: hashVerificationIdentifier } },
      ...googleOptions,
      emailAndPassword: {
        enabled: !opts.disablePasswordAuth,
        disableSignUp: !publicSignup,
        // Hosted MCP grants use the D1 generation trigger on the password write instead.
        revokeSessionsOnPasswordReset: true,
        resetPasswordTokenExpiresIn,
        ...(!opts.disablePasswordAuth && emailPort && emailConfig
          ? {
              sendResetPassword: createResetPasswordSender(
                emailPort,
                emailConfig,
                tokenHref,
                resetPasswordTokenExpiresIn,
                addresses?.resetHandoff,
              ),
            }
          : {}),
      },
      plugins: [
        redirectTargetPolicy,
        createKitOrganizationPlugin(),
        ...provider.plugins,
        ...(google ? [googleRedirectOnlyPlugin()] : []),
        ...(addresses?.plugins ?? []),
        ...passkeys.plugins,
        ...(opts.oidcSignIn ? [oidcSignInPlugin(db, trackedSignIn)] : []),
        ...(emailPort && emailConfig
          ? [
              magicLink({
                expiresIn: magicLinkExpiresIn,
                disableSignUp: !publicSignup,
                sendMagicLink: async ({ email, url }) => {
                  await sendMagicLinkMail(emailPort, {
                    email,
                    url,
                    emailConfig,
                    expiresInSec: magicLinkExpiresIn,
                    ...tokenHref,
                  })
                },
              }),
            ]
          : []),
      ],
      advanced: {
        disableOriginCheck: false,
        backgroundTasks: provider.backgroundTasks,
        database: { joins: true },
        useSecureCookies: false,
        cookiePrefix: `${hostPrefix}better-auth`,
        defaultCookieAttributes: { secure, path: '/' },
        cookies: {
          session_token: {
            name: sessionCookie,
            attributes: { httpOnly: true, sameSite: 'lax', path: '/', secure },
          },
        },
      },
      trustedOrigins,
    })
    const handle = keepRelativeRedirectsOnOrigin(createSafeHandler(instance.handler))
    instance.fetch = instance.handler = (request) => {
      if (
        opts.disablePasswordAuth &&
        isDisabledPasswordRoute(auth, new URL(request.url).pathname)
      ) {
        return Promise.resolve(new Response(null, { status: 404 }))
      }
      return provider.protectResponse?.(request, handle) ?? handle(request)
    }
    instance.api.getSession = withoutInactiveSession(instance.api.getSession)
    return instance
  })
  // Keyed by the returned handle: reading the issuer must not build the instance.
  recordSessionCookie(auth, sessionCookie, opts.secret)
  recordOidcProvider(auth, opts.oidcProvider)
  if (opts.disablePasswordAuth) disablePasswordRoutes(auth)
  return auth
}
