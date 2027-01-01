/**
 * Freshness and logout of the App sessions opened from an OpenID sign-in, over the opt-in
 * `oidc_sessions` schema set (ADR-0037). The App decides the limits, what each route requires and
 * whether a person is suspended; nothing here disables a User or touches a grant or an API key.
 */
import { and, eq, inArray, lt, type SQL, sql } from 'drizzle-orm'
import type { BetterAuthLike } from '../better-auth-port'
import { baSession } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import type { OidcSignInResult } from './oidc-client'
import { oidcSession, oidcSessionWithAuthTime } from './oidc-session-schema'

export type OidcSessionLimits = {
  /** How long one successful validation is relied on. Use a shorter value for privileged work. */
  freshForMs: number
  /** Longest life of the session since sign-in, whatever its validations. */
  absoluteLifetimeMs: number
  /**
   * Longest time since the person authenticated at the issuer (`auth_time`), whenever this session
   * was opened. The stricter of the two lifetimes applies. Requires
   * `oidcSignIn: 'tracked-auth-time'`; a session without that evidence is `expired`.
   */
  authenticationLifetimeMs?: number
  /** Epoch milliseconds. Defaults to `Date.now()`. */
  now?: number
}

export type OidcSessionState =
  /** The issuer confirmed the session recently enough. */
  | { status: 'fresh'; validatedAt: number; freshUntil: number }
  /** Revalidate before relying on the session; it is not ended. */
  | { status: 'stale'; validatedAt: number }
  /**
   * An absolute lifetime is over: only a new sign-in helps. With `reauthenticate`, pass it to
   * `client.start`: an issuer session still open would answer with the same authentication.
   */
  | { status: 'expired'; reauthenticate?: true }
  /** Opened by another sign-in method or before tracking, or already ended. */
  | { status: 'untracked' }

/** A verified logout token. It never says that the person is suspended. */
export type OidcLogoutNotice =
  /** One issuer session ended, in one browser. */
  | { scope: 'session'; issuer: string; sid: string; issuedAt: number }
  /** Every session of the subject ended at the issuer. */
  | { scope: 'account'; issuer: string; subject: string; issuedAt: number }

/** State of a session the App has already authenticated. Reads only, and never extends anything. */
export async function checkOidcSession(
  db: KitRepoDb,
  sessionId: string,
  { freshForMs, absoluteLifetimeMs, authenticationLifetimeMs, now = Date.now() }: OidcSessionLimits,
): Promise<OidcSessionState> {
  const [row] = await db
    .select({
      validatedAt: oidcSession.validatedAt,
      createdAt: baSession.createdAt,
      // Read on request only: an App without the limit may not have the column.
      ...(authenticationLifetimeMs === undefined
        ? {}
        : { authTime: oidcSessionWithAuthTime.authTime }),
    })
    .from(oidcSession)
    .innerJoin(baSession, eq(baSession.id, oidcSession.sessionId))
    .where(eq(oidcSession.sessionId, sessionId))
    .limit(1)
  if (!row) return { status: 'untracked' }
  // Written so that a limit that is not a number refuses.
  let expiresAt = row.createdAt.getTime() + absoluteLifetimeMs
  if (authenticationLifetimeMs !== undefined) {
    if (row.authTime == null) return { status: 'expired' }
    const authenticatedUntil = row.authTime * 1000 + authenticationLifetimeMs
    if (!(now < authenticatedUntil)) return { status: 'expired', reauthenticate: true }
    expiresAt = Math.min(expiresAt, authenticatedUntil)
  }
  if (!(now < expiresAt)) return { status: 'expired' }
  const { validatedAt } = row
  const freshUntil = Math.min(validatedAt + freshForMs, expiresAt)
  return now < freshUntil
    ? { status: 'fresh', validatedAt, freshUntil }
    : { status: 'stale', validatedAt }
}

function selected(target: OidcLogoutNotice | { sessionId: string }): SQL | undefined {
  if ('sessionId' in target) return eq(oidcSession.sessionId, target.sessionId)
  const issuer = eq(oidcSession.issuer, target.issuer)
  return target.scope === 'session'
    ? and(issuer, eq(oidcSession.sid, target.sid))
    : // Both times are the issuer's, so a late notice spares a sign-in that followed it.
      and(
        issuer,
        eq(oidcSession.subject, target.subject),
        lt(oidcSession.issuedAt, target.issuedAt),
      )
}

type ProviderLogoutApi = {
  endOidcUserSessions?: (input: {
    body: { userId: string; sessionIds: string[] }
  }) => Promise<unknown>
}

/**
 * Ends the tracked App sessions a logout notice, or one session ID, designates, and returns how
 * many. Repeating it ends nothing more. When this App is also an OpenID provider, its own relying
 * parties are notified.
 */
export async function endOidcSessions(
  auth: BetterAuthLike,
  db: KitRepoDb,
  target: OidcLogoutNotice | { sessionId: string },
): Promise<number> {
  if ('scope' in target && target.scope === 'account') {
    // Times in seconds cannot order a sign-in and a notice of the same second: ask the issuer.
    await db
      .update(oidcSession)
      .set({ validatedAt: 0 })
      .where(
        and(
          eq(oidcSession.issuer, target.issuer),
          eq(oidcSession.subject, target.subject),
          eq(oidcSession.issuedAt, target.issuedAt),
        ),
      )
  }
  const rows = await db
    .select({ id: baSession.id, userId: baSession.userId })
    .from(oidcSession)
    .innerJoin(baSession, eq(baSession.id, oidcSession.sessionId))
    .where(selected(target))
  if (rows.length === 0) return 0
  // The portable handle type omits plugin endpoints; this one exists only with `oidcProvider`.
  const { endOidcUserSessions } = auth.api as ProviderLogoutApi
  if (endOidcUserSessions) {
    for (const userId of new Set(rows.map((row) => row.userId))) {
      const sessionIds = rows.filter((row) => row.userId === userId).map(({ id }) => id)
      await endOidcUserSessions({ body: { userId, sessionIds } })
    }
  } else {
    const ids = JSON.stringify(rows.map(({ id }) => id))
    await db
      .delete(baSession)
      .where(inArray(baSession.id, sql`(SELECT value FROM json_each(${ids}))`))
  }
  return rows.length
}

/**
 * - `confirmed`: the issuer vouches for the same session; its freshness restarts.
 * - `ended`: the issuer no longer has that session for this browser; the App session is closed.
 * - `unavailable`: no answer to rely on. Nothing changed, and freshness keeps running out.
 */
export type OidcRevalidationOutcome = 'confirmed' | 'ended' | 'unavailable'

/** Applies the result of `client.revalidate` to the session that asked for it, and to no other. */
export async function settleOidcRevalidation(
  auth: BetterAuthLike,
  db: KitRepoDb,
  result: OidcSignInResult & { revalidation: { sessionId: string; requestedAt: number } },
): Promise<OidcRevalidationOutcome> {
  const { sessionId, requestedAt } = result.revalidation
  if (result.status === 'verified') {
    const { issuer, subject, claims } = result.identity
    // Another `sid` is a later sign-in at the issuer: it opens its own session, never revives this.
    const confirmed = await db
      .update(oidcSession)
      .set({ validatedAt: sql`max(${oidcSession.validatedAt}, ${requestedAt})` })
      .where(
        and(
          eq(oidcSession.sessionId, sessionId),
          eq(oidcSession.issuer, issuer),
          eq(oidcSession.subject, subject),
          eq(oidcSession.sid, String(claims.sid)),
        ),
      )
      .returning({ sessionId: oidcSession.sessionId })
    if (confirmed.length > 0) return 'confirmed'
  } else if (result.code !== 'login_required') {
    return 'unavailable'
  }
  await endOidcSessions(auth, db, { sessionId })
  return 'ended'
}
