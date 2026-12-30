import type { KitD1Database } from '@kit/db'
import type { AuthContext, BetterAuthPlugin } from 'better-auth'

/** What the Kit throttle asks the provider before it charges a request. Both reject on a failed read. */
export type OidcRequestChecks = {
  /**
   * The registered client whose secret this `Authorization` header proves, by the provider's own
   * check, or `null`.
   */
  authenticateClient: (context: AuthContext, authorization: string | null) => Promise<string | null>
  /** Whether a signing key is stored. Until then, a public key read creates one. */
  hasSigningKey: (context: AuthContext) => Promise<boolean>
}

/** Factory-facing composition contract; it never imports the optional provider peer. */
export type OidcProviderConfig = {
  waitUntil: (promise: Promise<unknown>) => void
  requestChecks?: OidcRequestChecks
  compose: (
    isActive: (userId: string) => Promise<boolean>,
    database: KitD1Database,
  ) => {
    plugins: BetterAuthPlugin[]
    protectResponse?: (
      request: Request,
      next: (request: Request) => Promise<Response>,
    ) => Promise<Response>
  }
}

export function providerComposition(
  provider: OidcProviderConfig | undefined,
  isActive: (userId: string) => Promise<boolean>,
  database: KitD1Database,
) {
  if (!provider)
    return {
      plugins: [],
      disabledPaths: undefined,
      backgroundTasks: undefined,
      protectResponse: undefined,
    }
  return {
    disabledPaths: [
      '/token',
      '/oauth2/create-client',
      '/oauth2/update-client',
      '/oauth2/delete-client',
      '/oauth2/client/rotate-secret',
    ],
    backgroundTasks: { handler: provider.waitUntil },
    ...provider.compose(isActive, database),
  }
}
