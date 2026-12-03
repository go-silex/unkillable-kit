import { authorizeHostedPrincipal } from '@kit/auth/snapshot'
import type { HostedMcpEnv } from './env'

/**
 * Admits the User only while `credentialGeneration` — the one attested with their session or
 * stamped on their consent — is current. The comparison happens in the read that checks the
 * account; the shell never stamps a generation it read itself.
 */
export async function accountAdmission(
  env: HostedMcpEnv,
  userId: string,
  credentialGeneration: number,
): Promise<Response | null> {
  const result = await authorizeHostedPrincipal({
    db: env.DB,
    principal: { userId, credentialGeneration },
  })
  if (result.status === 'allowed') return null
  if (result.status === 'denied') return new Response('Unauthorized', { status: 401 })
  return new Response('Service unavailable', {
    status: 503,
    headers: { 'Cache-Control': 'no-store' },
  })
}
