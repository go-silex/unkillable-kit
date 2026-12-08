import { authorizeHostedKey, type HostedKeyAdmission } from '@kit/auth/snapshot'
import type { HostedMcpIdentity } from '../identity'
import { MCP_KEY_PATH, MCP_PATH } from './host-policy'

type KeyLane =
  | Readonly<{
      admitted: true
      request: Request
      identity: HostedMcpIdentity
      admission: Extract<HostedKeyAdmission, { status: 'allowed' }>
    }>
  | Readonly<{ admitted: false; response: Response }>

/**
 * The opt-in key route (ADR-0015 D1). The lane is chosen by path, never by the Bearer's shape:
 * every Bearer here is judged as a key, and `/mcp` stays with the OAuth provider.
 */
export function isKeyRoute(url: URL): boolean {
  return url.pathname === MCP_KEY_PATH || url.pathname.startsWith(`${MCP_KEY_PATH}/`)
}

/**
 * Admits the key itself, or answers its refusal without an OAuth challenge so a key holder is never
 * steered into OAuth. An admitted request continues on the MCP transport's path without
 * `Authorization`: neither tools nor Product middleware see the key, and each dispatch
 * re-authenticates it privately.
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
      const transport = new URL(request.url)
      transport.pathname = MCP_PATH + transport.pathname.slice(MCP_KEY_PATH.length)
      return {
        admitted: true,
        request: new Request(transport, new Request(request, { headers })),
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
