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
import { oidcSession, oidcSessionWithAuthTime } from './oidc-session-schema'

/** The ID token claims a tracked session records; a verified identity carries them. */
const trackedClaims = z.object({
  sid: z.string().min(1),
  iat: z.number(),
  auth_time: z.unknown().optional(),
})
/** Same tolerance as the ID token checks of the client. */
const CLOCK_TOLERANCE_S = 30
/**
 * In seconds, and already past on the App's clock: `iat` comes from the same token, so a future
 * time or milliseconds in both would pass the table's `auth_time <= issued_at` and move the deadline.
 */
const authTimeClaim = z
  .number()
  .int()
  .positive()
  .refine((time) => time <= Date.now() / 1000 + CLOCK_TOLERANCE_S)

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
  authTime: number | undefined,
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
      const tracking = {
        sessionId: session.id,
        issuer,
        subject,
        sid,
        issuedAt: iat,
        validatedAt: session.createdAt.getTime(),
      }
      const [[created]] = await db.batch([
        db.insert(baSession).values(session).returning(),
        authTime === undefined
          ? db.insert(oidcSession).values(tracking)
          : db.insert(oidcSessionWithAuthTime).values({ ...tracking, authTime }),
      ])
      return created as R
    },
  }
}

/**
 * Composed by `createBetterAuth` with `oidcSignIn`. `tracked` records each session (ADR-0037);
 * `'tracked-auth-time'` also records when the person authenticated at the issuer.
 */
export function oidcSignInPlugin(db: KitRepoDb, tracked: boolean | 'tracked-auth-time') {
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
          const authTime =
            tracked === 'tracked-auth-time'
              ? authTimeClaim.safeParse(issued?.data.auth_time)
              : undefined
          if (authTime?.error) {
            throw new Error(
              "openOidcSession: oidcSignIn: 'tracked-auth-time' needs a verified auth_time claim, in seconds and not in the future; configure the issuer to send one",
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
                  authTime?.data,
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
    throw new Error("openOidcSession requires oidcSignIn: true, 'tracked' or 'tracked-auth-time'")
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
