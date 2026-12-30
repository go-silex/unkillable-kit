import type { CreateBetterAuthOpts } from '../better-auth-factory'
import { betterAuthDrizzleSchema, withBetterAuthRelations } from '../better-auth-schema'
import { pinLoginAddresses } from '../login-addresses/composition'
import type { OidcProviderConfig } from '../oidc/oidc-config'
import { withOptionalOidcSchema } from '../oidc/oidc-provider-schema'
import { composition } from '../passkeys/passkeys-config'

/**
 * Reads each factory option once, at the call, as the factory always did. The instance is built
 * on the first use of its handle: a caller that reuses or changes its options object meanwhile must
 * not change what an earlier handle builds with.
 */
export function readCallOptions(input: CreateBetterAuthOpts): CreateBetterAuthOpts {
  const options = {
    database: input.database,
    secret: input.secret,
    baseURL: input.baseURL,
    trustedOrigins: input.trustedOrigins,
    allowLoopbackOrigins: input.allowLoopbackOrigins,
    requestDerivedBaseURL: input.requestDerivedBaseURL,
    schema: input.schema,
    cookieName: input.cookieName,
    useSecureCookies: input.useSecureCookies,
    allowPublicSignup: input.allowPublicSignup,
    disablePasswordAuth: input.disablePasswordAuth,
    google: input.google,
    googleErrorURL: input.googleErrorURL,
    onFirstSession: input.onFirstSession,
    magicLinkExpiresIn: input.magicLinkExpiresIn,
    resetPasswordTokenExpiresIn: input.resetPasswordTokenExpiresIn,
    allowKitPlaceholderSecret: input.allowKitPlaceholderSecret,
    oidcProvider: pinProvider(input.oidcProvider),
    oidcSignIn: input.oidcSignIn,
    loginAddresses: pinLoginAddresses(input.loginAddresses),
    passkeys: input.passkeys,
    emailPort: input.emailPort,
    emailConfig: input.emailConfig,
  } satisfies Record<keyof CreateBetterAuthOpts, unknown>
  return options as CreateBetterAuthOpts
}

/** The provider's methods as they are at the call; `compose` still runs on the provider itself. */
function pinProvider(provider: OidcProviderConfig | undefined): OidcProviderConfig | undefined {
  if (!provider) return undefined
  const { waitUntil, compose, authenticateClient } = provider
  return {
    waitUntil,
    compose: (isActive, database) => compose.call(provider, isActive, database),
    authenticateClient: authenticateClient?.bind(provider),
  }
}

/**
 * The instance's tables, composed at the call from the schema map as it is then. The relations
 * get their own copy of the map: Drizzle resolves them lazily, when the database is opened.
 */
export function authSchema(options: CreateBetterAuthOpts) {
  const tables =
    !options.schema || options.schema === betterAuthDrizzleSchema
      ? betterAuthDrizzleSchema
      : withBetterAuthRelations({ ...options.schema })
  return {
    ...withOptionalOidcSchema(tables, options.oidcProvider !== undefined),
    ...options.passkeys?.[composition].schema,
  }
}
