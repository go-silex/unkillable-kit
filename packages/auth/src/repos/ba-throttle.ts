import { AppError } from '@kit/core'
import { and, eq, gt, sql } from 'drizzle-orm'
import { BA_BASE_PATH } from '../better-auth-base-path'
import type { BetterAuthLike } from '../better-auth-port'
import { emailBudgetKey } from '../policy/email-budget'
import { openIdBudget, type RequestSource, type SourceBudget } from '../policy/oidc-request-budget'
import { issuedSessionCookieName } from '../request/effective-session-cookie'
import { parseCookie } from '../session'
import { rateLimitBuckets } from '../tenancy-schema'
import type { KitRepoDb } from './db-type'
import { assertRateLimit, rateLimitWindowStart } from './rate-limit'

/**
 * Deny-by-default throttle in front of the Better Auth handler, on durable D1 buckets.
 *
 * The kit limiter is the only Better Auth limiter: `createBetterAuth` pins Better Auth's own one
 * off. New endpoints spend the address bucket by default. Only the two session reads spend
 * nothing. All windows are {@link BA_THROTTLE_WINDOW_MS}; limits are {@link BA_THROTTLE_LIMIT}
 * unless listed otherwise:
 * - `ba-auth:<ip>` — every other non-exempt HTTP request. An exact password sign-in can repay
 *   this charge in the same window, but only when the final response issues a new session.
 * - `ba-auth-start:<ip>` — exact `POST /sign-in/social` for a Google redirect without `idToken`.
 * - `ba-auth-callback:<ip>` — exact `GET /callback/google`.
 *   Each Google bucket allows {@link BA_GOOGLE_OAUTH_LIMIT} requests before Better Auth sees
 *   OAuth state. All three source buckets use {@link BA_NO_PLATFORM_IP} without a platform address.
 * - `ba-auth-oidc-public:<ip>`, `ba-auth-oidc-client:<client_id>`, `ba-auth-oidc-refused:<ip>` — the
 *   requests an OpenID client App's server makes ({@link openIdBudget}), only when `input.auth` is a
 *   Kit handle with the opt-in provider. The first two spend nothing else.
 * - `ba-auth-email:<sha256>` — POSTs that name an account by e-mail
 *   ({@link BA_EMAIL_BUDGET_PATHS}), so rotating addresses refills neither guesses nor mail sends.
 * - `ba-auth-session:<id>` — every non-exempt request that carries a session, except the POSTs that
 *   end sessions ({@link BA_SESSION_ENDING_PATHS}), keyed by the session id, not the account. A
 *   second session of the same account cannot spend this budget, so it cannot block the owner's
 *   password change. Those POSTs still spend the address bucket, so a full address bucket blocks
 *   them too (see `docs/kit/auth-abuse-response.md` § Residual risks).
 *
 * Paths come from `request.url`, the raw pathname Better Auth routes on — never a framework's
 * percent-decoded path.
 */

export const BA_THROTTLE_LIMIT = 20
export const BA_GOOGLE_OAUTH_LIMIT = 40
export const BA_THROTTLE_WINDOW_MS = 15 * 60 * 1000
/** Address bucket shared by every request without a platform address (off Cloudflare). */
export const BA_NO_PLATFORM_IP = 'no-platform-ip'

/** The only requests that spend nothing: GET session reads that test no password and no token. */
const EXEMPT_GETS: Record<string, true> = {
  [`${BA_BASE_PATH}/get-session`]: true,
  [`${BA_BASE_PATH}/ok`]: true,
}

/** POSTs that act on an existing account named by their `email` field (sign-in, mail sends). */
export const BA_EMAIL_BUDGET_PATHS: Readonly<Record<string, true>> = {
  [`${BA_BASE_PATH}/sign-in/email`]: true,
  [`${BA_BASE_PATH}/sign-in/magic-link`]: true,
  [`${BA_BASE_PATH}/request-password-reset`]: true,
  [`${BA_BASE_PATH}/send-verification-email`]: true,
}

/** POSTs that end sessions. They spend the address bucket, never the session's own. */
export const BA_SESSION_ENDING_PATHS: Readonly<Record<string, true>> = {
  [`${BA_BASE_PATH}/sign-out`]: true,
  [`${BA_BASE_PATH}/revoke-session`]: true,
  [`${BA_BASE_PATH}/revoke-sessions`]: true,
  [`${BA_BASE_PATH}/revoke-other-sessions`]: true,
}

/** better-call's JSON media rule (`getBody`): the only body Better Auth reads for these POSTs. */
const JSON_MEDIA = /^application\/([a-z0-9.+-]*\+)?json/i
/** RFC 5321 path limit: a longer value is no address. */
const MAX_EMAIL_LENGTH = 254
// Bound the work on a clone before the source charge. Larger bodies keep the ordinary budget.
const GOOGLE_START_CLASSIFIER_BYTES = 64 * 1024

/** True only for `GET` on exactly `/api/auth/get-session` or `/api/auth/ok`. */
export function isBaThrottleExempt(method: string, pathname: string): boolean {
  return method === 'GET' && EXEMPT_GETS[pathname] === true
}

export type BaThrottleInput = {
  /** The request about to reach the Better Auth handler. Its body is read through a clone. */
  request: Request
  /** Platform client address (`clientIp`), or `null` off the platform. */
  ip: string | null
  /**
   * Verified Better Auth session id of the request (`session.id` from `auth.api.getSession`), or
   * `null`. Never the account id, never the session token. Called at most once, after the source
   * charge.
   */
  sessionId: () => Promise<string | null>
  /**
   * The Kit auth handle about to serve the request. Without it, or without the opt-in OpenID
   * provider, OpenID server requests spend the ordinary address and session buckets.
   */
  auth?: BetterAuthLike
}

/** Settle once with the final response from this request's Kit Better Auth handler. */
export type BaThrottleSettlement = (response: Response, auth: BetterAuthLike) => Promise<void>

/**
 * Spend the buckets of one Better Auth request, or throw: `AppError.rateLimited` (429 with
 * `retryAfterSeconds`) on a full bucket, `AppError.validation` (400) on an e-mail-budget POST whose
 * e-mail cannot be read, `AppError.internal` (500) when D1 fails. Never lets a request through
 * on an error.
 *
 * When returned, call the settlement before returning the final response to the client.
 * A Product that ignores it keeps the original charge.
 */
export async function throttleBetterAuthRequest(
  db: KitRepoDb,
  input: BaThrottleInput,
): Promise<BaThrottleSettlement | undefined> {
  const { method } = input.request
  const pathname = new URL(input.request.url).pathname
  if (isBaThrottleExempt(method, pathname)) return
  const isPost = method === 'POST'
  const source = { pathname, address: input.ip ?? BA_NO_PLATFORM_IP }
  const { key, limit, serverRequest } =
    (await openIdBudget(db, input.auth, input.request, source, BA_THROTTLE_WINDOW_MS)) ??
    (await sourceBudget(input.request, source))
  const chargedAt = isPost && pathname === `${BA_BASE_PATH}/sign-in/email` ? Date.now() : undefined
  await assertRateLimit(db, key, limit, BA_THROTTLE_WINDOW_MS, chargedAt)
  if (serverRequest) return
  const endsSession =
    isPost && BA_SESSION_ENDING_PATHS[await spendEmail(db, input.request, pathname)]
  if (endsSession !== true) await spendSession(db, input)
  if (chargedAt !== undefined) {
    const window = rateLimitWindowStart(chargedAt, BA_THROTTLE_WINDOW_MS)
    return settlePasswordSignIn(db, key, window, input.request.headers.get('cookie'))
  }
}

async function sourceBudget(request: Request, source: RequestSource): Promise<SourceBudget> {
  const { method } = request
  const { pathname, address } = source
  if (method === 'GET' && pathname === `${BA_BASE_PATH}/callback/google`) {
    return { key: `ba-auth-callback:${address}`, limit: BA_GOOGLE_OAUTH_LIMIT }
  }
  if (
    method === 'POST' &&
    pathname === `${BA_BASE_PATH}/sign-in/social` &&
    (await isGoogleRedirectStart(request))
  ) {
    return { key: `ba-auth-start:${address}`, limit: BA_GOOGLE_OAUTH_LIMIT }
  }
  return { key: `ba-auth:${address}`, limit: BA_THROTTLE_LIMIT }
}

async function isGoogleRedirectStart(request: Request): Promise<boolean> {
  // Match better-call's allowed media type for this endpoint. Only positive proof moves the charge.
  const mediaType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  if (
    mediaType !== 'application/json' ||
    !request.body ||
    request.bodyUsed ||
    request.body.locked
  ) {
    return false
  }
  const reader = request.clone().body!.getReader()
  try {
    const decoder = new TextDecoder()
    let text = ''
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > GOOGLE_START_CLASSIFIER_BYTES) return false
      text += decoder.decode(value, { stream: true })
    }
    const body: unknown = JSON.parse(text + decoder.decode())
    return (
      typeof body === 'object' &&
      body !== null &&
      'provider' in body &&
      body.provider === 'google' &&
      !('idToken' in body)
    )
  } catch {
    // An unreadable clone cannot qualify for the special budget; the handler gets the original.
    return false
  } finally {
    // A tee's cancellation can wait for the other branch. Do not await it before admission.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function settlePasswordSignIn(
  db: KitRepoDb,
  key: string,
  window: number,
  requestCookie: string | null,
): BaThrottleSettlement {
  let settled = false
  return async (response, auth) => {
    if (settled) return
    settled = true
    if (response.status < 200 || response.status >= 400) return
    if (rateLimitWindowStart(Date.now(), BA_THROTTLE_WINDOW_MS) !== window) return
    const cookieName = issuedSessionCookieName(auth)
    if (!(cookieName && issuesSession(response, cookieName, requestCookie))) return

    try {
      await db
        .update(rateLimitBuckets)
        .set({ count: sql`${rateLimitBuckets.count} - 1` })
        .where(
          and(
            eq(rateLimitBuckets.bucketKey, key),
            eq(rateLimitBuckets.windowStartMs, window),
            gt(rateLimitBuckets.count, 0),
          ),
        )
        .run()
    } catch {
      // Admission already succeeded. Leave the charge rather than replacing a successful login.
      console.warn('ba_address_refund_failed')
    }
  }
}

function issuesSession(response: Response, cookieName: string, requestCookie: string | null) {
  const prefix = `${cookieName}=`
  let issued: string | undefined
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    if (!cookie.startsWith(prefix)) continue
    // Multiple writes for the same name are not reliable proof of a new live cookie.
    if (issued !== undefined) return false
    const [pair, ...attrs] = cookie.split(';')
    if (
      attrs.some((attr) => {
        const age = /^\s*max-age\s*=\s*(-?\d+)\s*$/i.exec(attr)
        return age !== null && Number(age[1]) <= 0
      })
    ) {
      return false
    }
    issued = pair.slice(prefix.length)
  }
  return Boolean(issued && issued !== parseCookie(requestCookie, cookieName))
}

/**
 * Trusted-internal admission only. The caller must authenticate actorId server-side; this function
 * does not authenticate or authorize the actor and must not be mounted on raw HTTP auth routes.
 * It charges an actor source instead of an IP or session, plus the same shared e-mail budget.
 */
export async function throttleBetterAuthActorRequest(
  db: KitRepoDb,
  input: { request: Request; actorId: string },
): Promise<void> {
  if (typeof input.actorId !== 'string' || input.actorId.trim().length === 0) {
    throw AppError.validation('This auth request needs a trusted actor')
  }
  const pathname = new URL(input.request.url).pathname
  if (isBaThrottleExempt(input.request.method, pathname)) return
  await spend(db, `ba-auth-actor:${input.actorId}`)
  if (input.request.method === 'POST') await spendEmail(db, input.request, pathname)
}

async function spendEmail(db: KitRepoDb, request: Request, pathname: string): Promise<string> {
  // Better Auth 404s a trailing slash while `advanced.skipTrailingSlashes` is off; matching the
  // bare path keeps both kit lists right if a product turns that option on.
  const bare = pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  if (BA_EMAIL_BUDGET_PATHS[bare] === true) await spend(db, await emailBucket(request))
  return bare
}

function spend(db: KitRepoDb, key: string): Promise<void> {
  return assertRateLimit(db, key, BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS)
}

async function spendSession(db: KitRepoDb, input: BaThrottleInput): Promise<void> {
  const id = await input.sessionId()
  if (id) await spend(db, `ba-auth-session:${id}`)
}

/**
 * Bucket of the e-mail Better Auth looks up: its JSON `email` field ({@link emailBudgetKey}).
 * Anything unreadable is a 400 here, so no e-mail-budget POST reaches Better Auth uncharged.
 */
async function emailBucket(request: Request): Promise<string> {
  let email: unknown
  if (JSON_MEDIA.test(request.headers.get('content-type') ?? '')) {
    try {
      const body: unknown = await request.clone().json()
      if (typeof body === 'object' && body !== null && 'email' in body) email = body.email
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e
    }
  }
  if (typeof email !== 'string' || email.length === 0 || email.length > MAX_EMAIL_LENGTH) {
    throw AppError.validation('This auth request needs one readable email')
  }
  return emailBudgetKey(email)
}
