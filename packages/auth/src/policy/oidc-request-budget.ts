import { AppError } from '@kit/core'
import type { AuthContext } from 'better-auth'
import { BA_BASE_PATH } from '../better-auth-base-path'
import type { BetterAuthLike } from '../better-auth-port'
import type { OidcProviderConfig } from '../oidc/oidc-config'

/** Exchanges per authenticated client: one per sign-in or session check, all its Users together. */
export const BA_OIDC_CLIENT_LIMIT = 600
/** Discovery and key reads per address. A sign-in or check makes three; Apps can share an address. */
export const BA_OIDC_PUBLIC_LIMIT = 6000
/** Token requests per address whose client the provider did not authenticate. */
export const BA_OIDC_REFUSED_LIMIT = 20

/** Public provider documents that a client App's server reads. They name no User or client. */
const PUBLIC_GETS: Readonly<Record<string, true>> = {
  [`${BA_BASE_PATH}/.well-known/openid-configuration`]: true,
  [`${BA_BASE_PATH}/jwks`]: true,
}
const TOKEN_PATH = `${BA_BASE_PATH}/oauth2/token`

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
 * Budget of a request that an OpenID client App's server makes: an exact GET of discovery or
 * signing keys, or an exact `POST /oauth2/token`. `undefined` for any other request, and whenever
 * `auth` is not a Kit handle created with the provider.
 *
 * Authenticates before any charge, so failures at a shared address cannot refuse a genuine client.
 * That costs at most one client lookup, and a refused request then spends its address bucket.
 */
export async function openIdBudget(
  auth: BetterAuthLike | undefined,
  request: Request,
  pathname: string,
  address: string,
): Promise<SourceBudget | undefined> {
  const authenticate = auth && clientAuthentication.get(auth)
  if (!authenticate) return
  if (request.method === 'GET' && PUBLIC_GETS[pathname] === true) {
    const key = `ba-auth-oidc-public:${address}`
    return { key, limit: BA_OIDC_PUBLIC_LIMIT, serverRequest: true }
  }
  if (request.method !== 'POST' || pathname !== TOKEN_PATH) return
  let clientId: string | null
  try {
    clientId = await authenticate(request.headers.get('authorization'))
  } catch {
    throw AppError.internal('OpenID client store unavailable')
  }
  if (clientId === null) {
    return { key: `ba-auth-oidc-refused:${address}`, limit: BA_OIDC_REFUSED_LIMIT }
  }
  const key = `ba-auth-oidc-client:${clientId}`
  return { key, limit: BA_OIDC_CLIENT_LIMIT, serverRequest: true }
}
