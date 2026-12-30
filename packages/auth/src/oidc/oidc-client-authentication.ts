import type { GenericEndpointContext } from '@better-auth/core'
import { getOAuthProviderApi } from '@better-auth/oauth-provider'
import type { AuthContext } from 'better-auth'
import { isAPIError } from 'better-auth/api'

/**
 * Runs the provider's own client check on the header alone. `registerOidcClient` assigns
 * `client_secret_basic`, so no body is read and no single-use assertion is spent; the token
 * endpoint still authenticates the whole request itself.
 */
export async function authenticateClient(context: AuthContext, authorization: string | null) {
  if (!(authorization && /^basic /i.test(authorization))) return null
  const provider = context.getPlugin('oauth-provider')
  if (!provider) return null
  const request = new Request(`${context.baseURL}/oauth2/token`, {
    method: 'POST',
    headers: { authorization },
  })
  const ctx = { context, request, body: {} } as unknown as GenericEndpointContext
  try {
    const { client } = await getOAuthProviderApi(ctx, provider.options).authenticateClient()
    return client.clientId
  } catch (error) {
    if (isAPIError(error) && error.statusCode < 500) return null
    throw error
  }
}

export async function hasSigningKey(context: AuthContext) {
  return (await context.adapter.findMany({ model: 'jwks', limit: 1 })).length > 0
}
