import type { KitD1Database } from '@kit/db'
import { drizzle } from 'drizzle-orm/d1'
import { createBetterAuth } from '../better-auth-factory'
import type { KitRepoDb } from '../repos/db-type'
import { findOidcUser } from '../repos/oidc-bindings'
import { createOidcClient, type OidcSignInResult } from './oidc-client'
import { createOidcLogoutReceiver } from './oidc-logout-receiver'
import {
  checkOidcSession,
  endOidcSessions,
  type OidcSessionLimits,
  settleOidcRevalidation,
} from './oidc-session'
import { openOidcSession } from './oidc-sign-in'

const ISSUER = 'https://auth.example.test/api/auth'
const MINUTE = 60_000
const DAY = 1440 * MINUTE

/** One App of the two-App example. Deployed twice, with its own origin, client, secret and store. */
export default {
  async fetch(request: Request, env: { DB: KitD1Database; ORIGIN: string }) {
    const url = new URL(request.url)
    const secret = `${env.ORIGIN}-test-secret`.padEnd(40, 'x')
    const db: KitRepoDb = drizzle(env.DB as Parameters<typeof drizzle>[0])
    const auth = createBetterAuth({
      database: env.DB,
      secret,
      baseURL: env.ORIGIN,
      trustedOrigins: [env.ORIGIN],
      allowPublicSignup: true,
      oidcSignIn: 'tracked-auth-time',
    })
    if (url.pathname.startsWith('/api/auth/')) return auth.handler(request)

    const now = () => Number(request.headers.get('x-test-now') ?? Date.now())
    const credentials = JSON.parse(request.headers.get('x-test-client') ?? '{}') as {
      clientId: string
      clientSecret: string
    }
    if (url.pathname === '/backchannel-logout') {
      return createOidcLogoutReceiver({ issuer: ISSUER, clientId: credentials.clientId }).receive(
        request,
        (notice) => endOidcSessions(auth, db, notice),
      )
    }
    const client = createOidcClient({
      issuer: ISSUER,
      ...credentials,
      callbackUrl: `${env.ORIGIN}/callback`,
      secret,
      allowReturnTo: ({ pathname }) => pathname.startsWith('/app/'),
      now,
    })

    async function afterCallback(result: OidcSignInResult) {
      const { revalidation, returnTo } = result
      if (revalidation) {
        const outcome = await settleOidcRevalidation(auth, db, { ...result, revalidation })
        // The page reads the browser's current session, which another tab may have replaced.
        return outcome === 'unavailable'
          ? new Response('unavailable', { status: 503 })
          : Response.redirect(`${env.ORIGIN}${returnTo}`)
      }
      if (result.status !== 'verified') return new Response(result.status, { status: 403 })
      const user = await findOidcUser(db, result.identity)
      if (user.status !== 'active') return new Response('no access', { status: 403 })
      const headers = await openOidcSession(auth, request, {
        ...result.identity,
        userId: user.userId,
      })
      if (!headers) return new Response('no access', { status: 403 })
      headers.set('location', returnTo)
      return new Response(null, { status: 302, headers })
    }

    if (url.pathname === '/start') return client.start(url.searchParams.get('returnTo'))
    if (url.pathname === '/callback') return client.complete(request, afterCallback)

    // Every other route is a page: ordinary work, privileged work with a shorter limit, or a page
    // whose sessions may last as long as the authentication.
    const limits: OidcSessionLimits = {
      freshForMs: url.pathname === '/app/privileged' ? MINUTE : 15 * MINUTE,
      absoluteLifetimeMs: url.pathname === '/app/long' ? 30 * DAY : 480 * MINUTE,
      authenticationLifetimeMs: 30 * DAY,
      now: now(),
    }
    const current = await auth.api.getSession({ headers: request.headers })
    if (!current) return new Response('signed out', { status: 401 })
    const state = await checkOidcSession(db, current.session.id, limits)
    if (state.status === 'fresh') return new Response(`fresh ${state.validatedAt}`)
    if (state.status === 'expired' && state.reauthenticate) {
      return client.start(url.pathname, { reauthenticate: true })
    }
    if (state.status !== 'stale') return new Response(state.status, { status: 401 })
    const check = await client.revalidate({
      sessionId: current.session.id,
      returnTo: url.pathname,
    })
    return check.status === 'redirect'
      ? check.response
      : new Response('unavailable', { status: 503 })
  },
}
