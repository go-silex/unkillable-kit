/**
 * Opens an App's own Better Auth session for a bound OpenID subject (ADR-0036). The endpoint has
 * no HTTP route: only server code holding a verified identity can call it.
 */
import { getCurrentAdapter, runWithAdapter } from '@better-auth/core/context'
import type { BetterAuthPlugin, DBAdapter } from 'better-auth'
import { APIError, createAuthEndpoint } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import * as z from 'zod'
import type { BetterAuthLike } from '../better-auth-port'
import { baSession } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { findOidcUser, type OidcSubject } from '../repos/oidc-bindings'
import { oidcSession } from './oidc-session-schema'

/** The ID token claims a tracked session records; a verified identity carries them. */
const trackedClaims = z.object({ sid: z.string().min(1), iat: z.number() })

type OidcSignInInput = OidcSubject & { userId: string; claims?: object }

/**
 * Writes a new session and its tracking row in one batch, so neither exists without the other.
 * Better Auth's session hooks run around this write as around any other.
 */
function trackingAdapter(
  adapter: DBAdapter,
  db: KitRepoDb,
  newId: () => string,
  { issuer, subject }: OidcSubject,
  { sid, iat }: z.infer<typeof trackedClaims>,
): DBAdapter {
  return {
    ...adapter,
    async create<T extends Record<string, unknown>, R = T>(query: {
      model: string
      data: Omit<T, 'id'>
      select?: string[]
      forceAllowId?: boolean
    }): Promise<R> {
      if (query.model !== 'session') return adapter.create<T, R>(query)
      const session = { ...query.data, id: newId() } as unknown as typeof baSession.$inferInsert &
        Pick<typeof baSession.$inferSelect, 'createdAt'>
      const [[created]] = await db.batch([
        db.insert(baSession).values(session).returning(),
        db.insert(oidcSession).values({
          sessionId: session.id,
          issuer,
          subject,
          sid,
          issuedAt: iat,
          validatedAt: session.createdAt.getTime(),
        }),
      ])
      return created as R
    },
  }
}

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
          const create = () => ctx.context.internalAdapter.createSession(userId)
          const session = issued
            ? await runWithAdapter(
                trackingAdapter(
                  { ...ctx.context.adapter, ...(await getCurrentAdapter(ctx.context.adapter)) },
                  db,
                  () => ctx.context.generateId({ model: 'session' }) || crypto.randomUUID(),
                  subject,
                  issued.data,
                ),
                create,
              )
            : await create()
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
