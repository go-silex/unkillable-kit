/**
 * Opens an App's own Better Auth session for a bound OpenID subject (ADR-0036). The endpoint has
 * no HTTP route: only server code holding a verified identity can call it.
 */
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import * as z from 'zod'
import type { BetterAuthLike } from '../better-auth-port'
import type { KitRepoDb } from '../repos/db-type'
import { findOidcUser, type OidcSubject } from '../repos/oidc-bindings'

/** Composed by `createBetterAuth` with `oidcSignIn: true`. */
export function oidcSignInPlugin(db: KitRepoDb) {
  return {
    id: 'kit-oidc-sign-in',
    endpoints: {
      openOidcSession: createAuthEndpoint.serverOnly(
        {
          method: 'POST',
          requireHeaders: true,
          body: z.object({ issuer: z.string(), subject: z.string(), userId: z.string() }),
        },
        async (ctx) => {
          const { userId, ...subject } = ctx.body
          const bound = await findOidcUser(db, subject)
          const user =
            bound.status === 'active' && bound.userId === userId
              ? await ctx.context.internalAdapter.findUserById(userId)
              : null
          if (!user) throw new APIError('UNAUTHORIZED')
          // The factory's session hooks stamp the credential generation and refuse a disabled User.
          const session = await ctx.context.internalAdapter.createSession(userId)
          await setSessionCookie(ctx, { session, user })
          return ctx.json({ userId })
        },
      ),
    },
  } satisfies BetterAuthPlugin
}

type OidcSignInApi = {
  openOidcSession?: (input: {
    body: OidcSubject & { userId: string }
    headers: Headers
    returnHeaders: true
  }) => Promise<{ headers: Headers }>
}

/**
 * Opens a session for the User the App admitted, and returns the response headers that set its
 * cookie. Returns `null`, without a session, when the subject is not bound to that User or the User
 * is no longer active.
 */
export async function openOidcSession(
  auth: BetterAuthLike,
  request: Request,
  { issuer, subject, userId }: OidcSubject & { userId: string },
): Promise<Headers | null> {
  // The portable handle type omits plugin endpoints; the check below proves this one is mounted.
  const api = auth.api as OidcSignInApi
  if (!api.openOidcSession) throw new Error('openOidcSession requires oidcSignIn: true')
  try {
    const { headers } = await api.openOidcSession({
      body: { issuer, subject, userId },
      headers: request.headers,
      returnHeaders: true,
    })
    return headers
  } catch (error) {
    if (error instanceof APIError && error.status === 'UNAUTHORIZED') return null
    throw error
  }
}
