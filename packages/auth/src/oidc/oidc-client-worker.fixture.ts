import type { KitD1Database } from '@kit/db'
import { drizzle } from 'drizzle-orm/d1'
import { createBetterAuth, type KitBetterAuth } from '../better-auth-factory'
import type { KitRepoDb } from '../repos/db-type'
import { bindOidcSubject, findOidcUser } from '../repos/oidc-bindings'
import { createOidcClient, type OidcSignInResult } from './oidc-client'
import { openOidcSession } from './oidc-sign-in'

const ORIGIN = 'https://client.example.test'

/** An App policy that binds the User the test names, then signs in whoever the subject resolves to. */
async function signIn(
  request: Request,
  database: KitD1Database,
  auth: KitBetterAuth,
  result: OidcSignInResult,
) {
  if (result.status !== 'verified') return Response.json(result)
  const db: KitRepoDb = drizzle(database as Parameters<typeof drizzle>[0])
  const { identity } = result
  const proven = request.headers.get('x-test-bind')
  if (proven) await bindOidcSubject(db, { ...identity, userId: proven })
  const user = await findOidcUser(db, identity)
  if (user.status !== 'active') return new Response(null, { status: 403 })
  const headers = await openOidcSession(auth, request, { ...identity, userId: user.userId })
  if (!headers) return new Response(null, { status: 403 })
  headers.set('location', result.returnTo)
  return new Response(null, { status: 302, headers })
}

// This entry point is bundled only by the workerd integration test. The test supplies the
// credentials it registered; without them the App has no OIDC client.
export default {
  fetch(request: Request, env: { DB: KitD1Database }) {
    const url = new URL(request.url)
    const signingIn = request.headers.has('x-test-sign-in')
    const auth = createBetterAuth({
      database: env.DB,
      secret: 'test-client-app-secret-xxxxxxxxx32c!!',
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
      allowPublicSignup: true,
      oidcSignIn: signingIn,
    })
    if (url.pathname.startsWith('/api/auth/')) return auth.handler(request)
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
    return client.complete(request, (result) =>
      signingIn ? signIn(request, env.DB, auth, result) : Response.json(result),
    )
  },
}
