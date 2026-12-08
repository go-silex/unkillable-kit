import { authorizeHostedKey, type HostedKeyAdmission, isHostedKeyBearer } from '@kit/auth/snapshot'
import type { HostedMcpIdentity } from '../identity'
import { MCP_PATH } from './host-policy'

type KeyLane =
  | Readonly<{
      admitted: true
      request: Request
      identity: HostedMcpIdentity
      admission: Extract<HostedKeyAdmission, { status: 'allowed' }>
    }>
  | Readonly<{ admitted: false; response: Response }>

/**
 * A request the opt-in key lane owns (ADR-0015 D1): the provider's API paths and methods, with a
 * Bearer in the Kit key format. Decided before the provider is built, which would refuse it.
 */
export function isKeyLaneRequest(request: Request, url: URL): boolean {
  return (
    request.method !== 'OPTIONS' &&
    (url.pathname === MCP_PATH || url.pathname.startsWith(`${MCP_PATH}/`)) &&
    isHostedKeyBearer(request.headers.get('authorization'))
  )
}

/**
 * Admits the key itself, or answers its refusal without an OAuth challenge so a key holder is never
 * steered into OAuth. An admitted request continues without `Authorization`: neither tools nor
 * Product middleware see the key, and each dispatch re-authenticates it privately.
 */
export async function admitKeyLane(request: Request, db: D1Database): Promise<KeyLane> {
  const admission = await authorizeHostedKey({
    db,
    authorization: request.headers.get('authorization'),
  })
  const noStore = { 'Cache-Control': 'no-store' }
  switch (admission.status) {
    case 'allowed': {
      const { userId, organizationId } = admission.identity
      const headers = new Headers(request.headers)
      headers.delete('authorization')
      return {
        admitted: true,
        request: new Request(request, { headers }),
        identity: { userId, apiKey: Object.freeze({ organizationId }) },
        admission,
      }
    }
    case 'denied': {
      const headers = { ...noStore, 'WWW-Authenticate': 'Bearer error="invalid_token"' }
      return { admitted: false, response: new Response('Unauthorized', { status: 401, headers }) }
    }
    case 'forbidden':
      return {
        admitted: false,
        response: new Response('Forbidden', { status: 403, headers: noStore }),
      }
    case 'unavailable':
      return {
        admitted: false,
        response: new Response('Service unavailable', { status: 503, headers: noStore }),
      }
  }
}
