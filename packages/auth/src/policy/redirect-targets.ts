import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'

/** Caller-supplied redirect targets, refused with the error the mount returns for an untrusted origin. */
const CALLER_TARGETS = {
  callbackURL: { message: 'Invalid callbackURL', code: 'INVALID_CALLBACK_URL' },
  errorCallbackURL: { message: 'Invalid errorCallbackURL', code: 'INVALID_ERROR_CALLBACK_URL' },
  newUserCallbackURL: {
    message: 'Invalid newUserCallbackURL',
    code: 'INVALID_NEW_USER_CALLBACK_URL',
  },
  redirectTo: { message: 'Invalid redirectURL', code: 'INVALID_REDIRECT_URL' },
} as const

// Two references: a target that names one of their hosts still leaves the other.
const REFERENCES = [
  new URL('https://a.redirect-target.invalid'),
  new URL('https://b.redirect-target.invalid'),
]

/** Absolute targets keep their own origin and are judged by the trusted-origin check. */
function relativeLeavesOrigin(target: string, base: URL) {
  return !URL.canParse(target) && URL.parse(target, base)?.origin !== base.origin
}

/** A redirect can be built from the normalized target; a browser then resolves that form. */
export function callerTargetLeavesOrigin(target: string) {
  if (URL.canParse(target)) return false
  return REFERENCES.some((base) => {
    const resolved = URL.parse(target, base)
    if (resolved?.origin !== base.origin) return true
    return relativeLeavesOrigin(`${resolved.pathname}${resolved.search}${resolved.hash}`, base)
  })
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
