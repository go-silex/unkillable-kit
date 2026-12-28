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
import { oidcSession } from './oidc-session-schema'

/** The ID token claims a tracked session records; a verified identity carries them. */
const trackedClaims = z.object({ sid: z.string().min(1), iat: z.number() })

type OidcSignInInput = OidcSubject & { userId: string; claims?: object }

/** Composed by `createBetterAuth` with `oidcSignIn`; `tracked` records each session (ADR-0037). */
export function oidcSignInPlugin(db: KitRepoDb, tracked: boolean) {
  return {
    id: 'kit-oidc-sign-in',
    endpoints: {
      openOidcSession: createAuthEndpoint.serverOnly(
        {
          method: 'POST',
          requireHeaders: true,
          body: z.object({
            issuer: z.string(),
            subject: z.string(),
            userId: z.string(),
            claims: z.unknown(),
          }),
        },
        async (ctx) => {
          const { userId, claims, ...subject } = ctx.body
          const bound = await findOidcUser(db, subject)
          const user =
            bound.status === 'active' && bound.userId === userId
              ? await ctx.context.internalAdapter.findUserById(userId)
              : null
          if (!user) throw new APIError('UNAUTHORIZED')
          const issued = tracked ? trackedClaims.safeParse(claims) : undefined
          if (issued?.error) {
            throw new Error(
              'openOidcSession: a tracked session needs the verified claims with a sid; the issuer sends one to clients with a back-channel logout URI',
            )
          }
          // The factory's session hooks stamp the credential generation and refuse a disabled User.
          const session = await ctx.context.internalAdapter.createSession(userId)
          if (issued) {
            // Before the cookie: a session that could not be recorded never reaches the browser.
            await db.insert(oidcSession).values({
              sessionId: session.id,
              ...subject,
              sid: issued.data.sid,
              issuedAt: issued.data.iat,
              validatedAt: session.createdAt.getTime(),
            })
          }
          await setSessionCookie(ctx, { session, user })
          return ctx.json({ userId })
        },
      ),
    },
  } satisfies BetterAuthPlugin
}

type OidcSignInApi = {
  openOidcSession?: (input: {
    body: OidcSignInInput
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
  { issuer, subject, userId, claims }: OidcSignInInput,
): Promise<Headers | null> {
  // The portable handle type omits plugin endpoints; the check below proves this one is mounted.
  const api = auth.api as OidcSignInApi
  if (!api.openOidcSession)
    throw new Error("openOidcSession requires oidcSignIn: true or 'tracked'")
  try {
    const { headers } = await api.openOidcSession({
      body: { issuer, subject, userId, claims },
      headers: request.headers,
      returnHeaders: true,
    })
    return headers
  } catch (error) {
    if (error instanceof APIError && error.status === 'UNAUTHORIZED') return null
    throw error
  }
}
