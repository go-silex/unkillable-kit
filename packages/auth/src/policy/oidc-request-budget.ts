import { AppError } from '@kit/core'
import type { AuthContext } from 'better-auth'
import { BA_BASE_PATH } from '../better-auth-base-path'
import type { BetterAuthLike } from '../better-auth-port'
import type { OidcProviderConfig } from '../oidc/oidc-config'
import type { KitRepoDb } from '../repos/db-type'
import { rateLimitCount } from '../repos/rate-limit'

/** Exchanges per authenticated client: one per sign-in or session check, all its Users together. */
export const BA_OIDC_CLIENT_LIMIT = 600
/** Discovery and key reads per address. A sign-in or check makes three; Apps can share an address. */
export const BA_OIDC_PUBLIC_LIMIT = 6000
/** Token requests per address whose client the provider did not authenticate. */
export const BA_OIDC_REFUSED_LIMIT = 20
/**
 * Refusals per address after which token requests are no longer authenticated at all. As high as the
 * public limit, so a caller sharing an address needs as many requests to stop the exchanges of
 * genuine clients as to stop the discovery they already depend on.
 */
export const BA_OIDC_UNVERIFIED_LIMIT = BA_OIDC_PUBLIC_LIMIT

/** Public provider documents, with the methods it serves. They name no User or client. */
const PUBLIC_DOCUMENTS: Readonly<Record<string, readonly string[]>> = {
  [`${BA_BASE_PATH}/.well-known/openid-configuration`]: ['GET', 'HEAD'],
  [`${BA_BASE_PATH}/.well-known/oauth-authorization-server`]: ['GET', 'HEAD'],
  [`${BA_BASE_PATH}/jwks`]: ['GET'],
}
const TOKEN_PATH = `${BA_BASE_PATH}/oauth2/token`

/** Raw pathname, and the platform address or the shared fallback. */
export type RequestSource = { pathname: string; address: string }
/** `serverRequest`: an App server's own request, which spends no budget of a person. */
export type SourceBudget = { key: string; limit: number; serverRequest?: true }

type AuthenticateClient = (authorization: string | null) => Promise<string | null>
const clientAuthentication = new WeakMap<BetterAuthLike, AuthenticateClient>()

/** Bind the opted-in provider's client check to its Kit auth handle, without building it. */
export function recordOidcProvider(auth: BetterAuthLike, provider?: OidcProviderConfig): void {
  const authenticate = provider?.authenticateClient
  if (!authenticate) return
  const issuer = auth as BetterAuthLike & { $context: Promise<AuthContext> }
  clientAuthentication.set(auth, async (header) => authenticate(await issuer.$context, header))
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
  auth: BetterAuthLike | undefined,
  request: Request,
  { pathname, address }: RequestSource,
  windowMs: number,
): Promise<SourceBudget | undefined> {
  const authenticate = auth && clientAuthentication.get(auth)
  if (!authenticate) return
  if (PUBLIC_DOCUMENTS[pathname]?.includes(request.method)) {
    const key = `ba-auth-oidc-public:${address}`
    return { key, limit: BA_OIDC_PUBLIC_LIMIT, serverRequest: true }
  }
  if (request.method !== 'POST' || pathname !== TOKEN_PATH) return
  const refused = { key: `ba-auth-oidc-refused:${address}`, limit: BA_OIDC_REFUSED_LIMIT }
  if ((await rateLimitCount(db, refused.key, windowMs)) >= BA_OIDC_UNVERIFIED_LIMIT) return refused
  let clientId: string | null
  try {
    clientId = await authenticate(request.headers.get('authorization'))
  } catch {
    throw AppError.internal('OpenID client store unavailable')
  }
  if (clientId === null) return refused
  const key = `ba-auth-oidc-client:${clientId}`
  return { key, limit: BA_OIDC_CLIENT_LIMIT, serverRequest: true }
}
