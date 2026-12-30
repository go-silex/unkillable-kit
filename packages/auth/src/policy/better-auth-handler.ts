import { AppError } from '@kit/core'
import type { Handler } from 'hono'
import type { BetterAuthLike } from '../better-auth-port'
import { isBaOrganizationRoute } from '../org-route-deny'
import { throttleBetterAuthRequest } from '../repos/ba-throttle'
import type { KitRepoDb } from '../repos/db-type'
import { clientIp } from '../repos/rate-limit'
import { scrubBetterAuthServerError } from './ba-server-error'
import { isDisabledPasswordRoute } from './password-routes'
import { isPasswordSignInPath, normalizePasswordSignInResponse } from './sign-in-anti-enum'
import { isEmailSignUpPath, normalizeEmailSignUpResponse } from './sign-up-anti-enum'

export type BetterAuthHandlerEnv = {
  Variables: {
    db?: KitRepoDb
    betterAuth?: BetterAuthLike & { handler(request: Request): Response | Promise<Response> }
    requestId?: string
  }
}

function assertMountedRoute(auth: BetterAuthLike, pathname: string): void {
  if (isBaOrganizationRoute(pathname)) {
    throw AppError.notFound(
      'Better Auth organization routes are off; use the kit organization APIs',
    )
  }
  if (isDisabledPasswordRoute(auth, pathname)) {
    throw AppError.notFound('Better Auth password routes are off')
  }
}

/** Mount on /api/auth/* after binding the request-scoped database and Better Auth instance. */
export function createBetterAuthHandler(): Handler<BetterAuthHandlerEnv> {
  return async (c) => {
    const auth = c.get('betterAuth')
    if (!auth) throw AppError.internal('Better Auth not initialized')
    const pathname = new URL(c.req.raw.url).pathname
    assertMountedRoute(auth, pathname)
    const db = c.get('db')
    if (!db) throw AppError.internal('db not bound — withDb middleware required')
    const settle = await throttleBetterAuthRequest(db, {
      request: c.req.raw,
      ip: clientIp(c.req),
      auth,
      sessionId: async () => {
        const session = await auth.api.getSession({
          headers: c.req.raw.headers,
          query: { disableRefresh: true },
        })
        return session?.session.id ?? null
      },
    })
    const raw = await auth.handler(c.req.raw)
    const requestId = c.get('requestId') || 'req_unknown'
    const res = scrubBetterAuthServerError(raw, requestId)
    if (
      res.status === 409 &&
      c.req.raw.method === 'POST' &&
      (isPasswordSignInPath(pathname) || isEmailSignUpPath(pathname))
    ) {
      // Preflight can request restart before account handling. If a capsule
      // expires later, a successful credential check may already have written
      // a session; never pass its cookie through with the restart signal.
      const body: unknown = await res
        .clone()
        .json()
        .catch(() => null)
      if (
        body &&
        typeof body === 'object' &&
        'code' in body &&
        body.code === 'OIDC_RESTART_REQUIRED'
      ) {
        return Response.json(
          {
            error: { code: body.code, message: 'Restart authorization from the client.' },
            requestId,
          },
          { status: 409, headers: { 'cache-control': 'no-store', 'x-request-id': requestId } },
        )
      }
    }
    const signIn = normalizePasswordSignInResponse(c.req.raw, res, requestId)
    const response = await normalizeEmailSignUpResponse(c.req.raw, signIn, requestId)
    if (settle) await settle(response, auth)
    return response
  }
}
