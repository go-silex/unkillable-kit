import { AppError } from '@kit/core'
import type { AuthContext } from 'better-auth'
import { BA_BASE_PATH } from '../better-auth-base-path'
import type { BetterAuthLike } from '../better-auth-port'
import type { OidcProviderConfig, OidcRequestChecks } from '../oidc/oidc-config'
import type { KitRepoDb } from '../repos/db-type'
import { assertRateLimitNotReached } from '../repos/rate-limit'

/** Exchanges per authenticated client: one per sign-in or session check, all its Users together. */
export const BA_OIDC_CLIENT_LIMIT = 600
/** Discovery and key reads per address. A sign-in or check makes three; Apps can share an address. */
export const BA_OIDC_PUBLIC_LIMIT = 6000
/** Key reads per address while the provider has no key: each may create one, as the library does. */
export const BA_OIDC_FIRST_KEY_LIMIT = 20
/** Token requests per address whose client the provider did not authenticate. */
export const BA_OIDC_REFUSED_LIMIT = 20
/**
 * Refusals per address after which token requests are no longer authenticated at all. As high as the
 * public limit, so a caller sharing an address needs as many requests to stop the exchanges of
 * genuine clients as to stop the discovery they already depend on.
 */
export const BA_OIDC_UNVERIFIED_LIMIT = 6000

/** Public provider documents, with the methods it serves. They name no User or client. */
const PUBLIC_DOCUMENTS: Readonly<Record<string, readonly string[]>> = {
  [`${BA_BASE_PATH}/.well-known/openid-configuration`]: ['GET', 'HEAD'],
  [`${BA_BASE_PATH}/.well-known/oauth-authorization-server`]: ['GET', 'HEAD'],
}
const KEYS_PATH = `${BA_BASE_PATH}/jwks`
const TOKEN_PATH = `${BA_BASE_PATH}/oauth2/token`

/** Raw pathname, and the platform address or the shared fallback. */
export type RequestSource = { pathname: string; address: string }
/** `serverRequest`: an App server's own request, which spends no budget of a person. */
export type SourceBudget = { key: string; limit: number; serverRequest?: true }

type ProviderHandle = { checks: OidcRequestChecks; context: () => Promise<AuthContext> }
const providers = new WeakMap<BetterAuthLike, ProviderHandle>()

/** Bind the opted-in provider's own checks to its Kit auth handle, without building it. */
export function recordOidcProvider(auth: BetterAuthLike, provider?: OidcProviderConfig): void {
  const checks = provider?.requestChecks
  if (!checks) return
  const issuer = auth as BetterAuthLike & { $context: Promise<AuthContext> }
  providers.set(auth, { checks, context: () => issuer.$context })
}

/** Fail closed: a provider store that cannot be read selects no budget. */
async function readStore<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch {
    throw AppError.internal('OpenID provider store unavailable')
  }
}

/**
 * Budget of a request that an OpenID client App's server makes: an exact read of discovery or
 * signing keys, or an exact `POST /oauth2/token`. `undefined` for any other request, and whenever
 * `auth` is not a Kit handle created with the provider.
 *
 * Authenticates before the charge, so failures at a shared address do not refuse a genuine client,
 * until the address reaches {@link BA_OIDC_UNVERIFIED_LIMIT} refusals. Only refusals count there.
 */
export async function openIdBudget(
  db: KitRepoDb,
  auth: BetterAuthLike,
  request: Request,
  { pathname, address }: RequestSource,
  windowMs: number,
): Promise<SourceBudget | undefined> {
  const provider = providers.get(auth)
  if (!provider) return
  const { method, headers } = request
  const publicRead: SourceBudget = {
    key: `ba-auth-oidc-public:${address}`,
    limit: BA_OIDC_PUBLIC_LIMIT,
    serverRequest: true,
  }
  if (PUBLIC_DOCUMENTS[pathname]?.includes(method)) return publicRead
  if (method === 'GET' && pathname === KEYS_PATH) {
    if (await readStore(async () => provider.checks.hasSigningKey(await provider.context())))
      return publicRead
    const key = `ba-auth-oidc-first-key:${address}`
    return { key, limit: BA_OIDC_FIRST_KEY_LIMIT, serverRequest: true }
  }
  if (method !== 'POST' || pathname !== TOKEN_PATH) return
  const refusedKey = `ba-auth-oidc-refused:${address}`
  await assertRateLimitNotReached(db, refusedKey, BA_OIDC_UNVERIFIED_LIMIT, windowMs)
  const clientId = await readStore(async () =>
    provider.checks.authenticateClient(await provider.context(), headers.get('authorization')),
  )
  if (clientId === null) return { key: refusedKey, limit: BA_OIDC_REFUSED_LIMIT }
  const key = `ba-auth-oidc-client:${clientId}`
  return { key, limit: BA_OIDC_CLIENT_LIMIT, serverRequest: true }
}
