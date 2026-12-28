import type { KitD1Database } from '@kit/db'
import { createBetterAuth } from '../better-auth-factory'
import { createOidcClient } from './oidc-client'

const ORIGIN = 'https://client.example.test'

// This entry point is bundled only by the workerd integration test. The test supplies the
// credentials it registered; without them the App has no OIDC client.
export default {
  fetch(request: Request, env: { DB: KitD1Database }) {
    const url = new URL(request.url)
    if (url.pathname.startsWith('/api/auth/')) {
      return createBetterAuth({
        database: env.DB,
        secret: 'test-client-app-secret-xxxxxxxxx32c!!',
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
        allowPublicSignup: true,
      }).handler(request)
    }
    const credentials = request.headers.get('x-test-client')
    if (!credentials) return new Response(null, { status: 404 })
    const client = createOidcClient({
      issuer: 'https://auth.example.test/api/auth',
      ...(JSON.parse(credentials) as { clientId: string; clientSecret: string }),
      callbackUrl: `${ORIGIN}/callback`,
      secret: 'test-client-app-secret-xxxxxxxxx32c!!',
      allowReturnTo: ({ pathname }) => pathname.startsWith('/app/'),
    })
    if (url.pathname === '/start') return client.start(url.searchParams.get('returnTo'))
    return client.complete(request, (result) => Response.json(result))
  },
}
