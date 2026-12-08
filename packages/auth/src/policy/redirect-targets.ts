import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'

/** Caller-supplied redirect targets, refused with the error the mount returns for an untrusted origin. */
const CALLER_TARGETS = {
  callbackURL: { code: 'INVALID_CALLBACK_URL', message: 'Invalid callbackURL' },
  errorCallbackURL: { code: 'INVALID_ERROR_CALLBACK_URL', message: 'Invalid errorCallbackURL' },
  newUserCallbackURL: {
    code: 'INVALID_NEW_USER_CALLBACK_URL',
    message: 'Invalid newUserCallbackURL',
  },
  redirectTo: { code: 'INVALID_REDIRECT_URL', message: 'Invalid redirectURL' },
} as const

const REFERENCE = new URL('https://redirect-target.invalid')

/** Absolute targets keep their own origin and are judged by the trusted-origin check. */
function relativeLeavesOrigin(target: string, base: URL) {
  return !URL.canParse(target) && URL.parse(target, base)?.origin !== base.origin
}

/** A redirect can be built from the normalized target; a browser then resolves that form. */
function callerTargetLeavesOrigin(target: string) {
  if (relativeLeavesOrigin(target, REFERENCE)) return true
  if (URL.canParse(target)) return false
  const { pathname, search, hash } = new URL(target, REFERENCE)
  return relativeLeavesOrigin(`${pathname}${search}${hash}`, REFERENCE)
}

/** Refuses, on every route and before it runs, a relative target that a browser would follow off origin. */
export const redirectTargetPolicy = {
  id: 'kit-redirect-targets',
  hooks: {
    before: [
      {
        matcher: () => true,
        handler: createAuthMiddleware(async (ctx) => {
          for (const source of [ctx.body, ctx.query]) {
            if (typeof source !== 'object' || source === null) continue
            for (const [key, error] of Object.entries(CALLER_TARGETS)) {
              const values: unknown[] = [source[key]].flat()
              if (values.some((v) => typeof v === 'string' && callerTargetLeavesOrigin(v))) {
                throw new APIError('FORBIDDEN', error)
              }
            }
          }
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin

/**
 * A `Location` that needs the request URL to resolve must land on the request origin. Absolute
 * redirects pass: their targets were checked on entry or registered by an OIDC client.
 */
export function keepRelativeRedirectsOnOrigin(
  handle: (request: Request) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const response = await handle(request)
    const location = response.headers.get('location')
    if (location === null || !relativeLeavesOrigin(location, new URL(request.url))) return response
    console.error('[Better Auth] redirect_refused')
    const headers = new Headers({ 'cache-control': 'no-store' })
    for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie)
    return Response.json(CALLER_TARGETS.redirectTo, { status: 403, headers })
  }
}
