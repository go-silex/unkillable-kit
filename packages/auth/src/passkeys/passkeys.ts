/**
 * Optional passkeys for existing Users (ADR-0038). `@better-auth/passkey` owns WebAuthn; this entry
 * fixes the relying party, limits enrollment and management to the holder, and admits a sign-in
 * only while its credential still exists. The session is the factory's own.
 */
import { getBetterAuthVersion, tryGetCurrentAuthEndpointContext } from '@better-auth/core/context'
import { passkey } from '@better-auth/passkey'
import type { BetterAuthPlugin, DBAdapter } from 'better-auth'
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api'
import { isDelegatedSession } from '../login-addresses/requests'
import type { KitRepoDb } from '../repos/db-type'
import type { PasskeysConfig } from './passkeys-config'
import { passkeysDrizzleSchema } from './schema'

export type PasskeysOptions = {
  /** App name shown by the browser and the authenticator. */
  rpName: string
  /**
   * Exact origin of the App pages that run the ceremonies, listed in `trustedOrigins`. Its host is
   * the relying party ID: changing the host makes enrolled passkeys unusable.
   */
  origin: string
}

const signInPath = '/passkey/verify-authentication'
const signInPaths = ['/passkey/generate-authenticate-options', signInPath]
const enrollmentPaths = ['/passkey/generate-register-options', '/passkey/verify-registration']

/** Every passkey route except sign-in acts on the holder's own credentials. */
function holderPolicy(db: () => KitRepoDb): BetterAuthPlugin {
  return {
    id: 'kit-passkey-policy',
    init: (ctx) => {
      const pinned = '1.7.30'
      // `protectSignIn` relies on the order of the extension's writes in this version.
      if (
        ctx.version !== pinned ||
        getBetterAuthVersion() !== pinned ||
        ctx.options.plugins?.find((plugin) => plugin.id === 'passkey')?.version !== pinned
      ) {
        throw new Error('Kit passkeys require Better Auth, core and passkey 1.7.30')
      }
    },
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path?.startsWith('/passkey/') === true && !signInPaths.includes(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const current = await getSessionFromCtx(ctx)
            // The endpoint itself refuses a missing session.
            if (!current) return
            if (await isDelegatedSession(db(), current.session.id)) {
              throw new APIError('FORBIDDEN', {
                code: 'HOLDER_SESSION_REQUIRED',
                message: 'Only the holder can manage passkeys',
              })
            }
            if (!enrollmentPaths.includes(ctx.path)) return
            // A first email proof removes earlier accounts and sessions, but not passkeys: whoever
            // registered someone else's address would keep access after its owner proves it.
            if (!current.user.emailVerified) {
              throw new APIError('FORBIDDEN', {
                code: 'EMAIL_NOT_VERIFIED',
                message: 'Verify the email address first',
              })
            }
            if (ctx.body?.createSession) {
              throw new APIError('BAD_REQUEST', {
                code: 'ENROLLMENT_SESSION_REFUSED',
                message: 'Enrollment does not open a session',
              })
            }
          }),
        },
      ],
    },
  }
}

/**
 * The admission point of a sign-in: the counter write that follows a verified assertion and precedes
 * the session. The extension ignores a write that finds no row, so a credential removed during the
 * ceremony would still sign in.
 */
function protectSignIn(adapter: DBAdapter): void {
  const { update } = adapter
  adapter.update = async <T>(query: Parameters<DBAdapter['update']>[0]): Promise<T | null> => {
    const row = await update<T>(query)
    if (
      !row &&
      query.model === 'passkey' &&
      tryGetCurrentAuthEndpointContext()?.path === signInPath
    ) {
      throw new APIError('UNAUTHORIZED', {
        code: 'PASSKEY_NOT_FOUND',
        message: 'Passkey not found',
      })
    }
    return row
  }
}

/** Separate entry point keeps the passkey peer out of the default factory import. */
export function createPasskeys({ rpName, origin }: PasskeysOptions): PasskeysConfig {
  return {
    schema: passkeysDrizzleSchema,
    compose: (trustedOrigins, db) => {
      if (!trustedOrigins.includes(origin)) {
        throw new Error('passkeys.origin must be listed in trustedOrigins')
      }
      return {
        plugins: [
          holderPolicy(db),
          passkey({
            rpName,
            rpID: new URL(origin).hostname,
            origin,
            authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
            registration: { requireSession: true },
          }),
        ],
        protect: protectSignIn,
      }
    },
  }
}
