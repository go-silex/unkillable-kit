import { authorizeHostedPrincipal } from '@kit/auth/snapshot'
import type { HostedMcpEnv } from './env'

export async function accountAdmission(
  env: HostedMcpEnv,
  userId: string,
  credentialGeneration?: number,
): Promise<number | Response> {
  const result = await authorizeHostedPrincipal({
    db: env.DB,
    principal: credentialGeneration === undefined ? { userId } : { userId, credentialGeneration },
  })
  if (result.status === 'allowed') return result.principal.credentialGeneration
  if (result.status === 'denied') return new Response('Unauthorized', { status: 401 })
  return new Response('Service unavailable', {
    status: 503,
    headers: { 'Cache-Control': 'no-store' },
  })
}
