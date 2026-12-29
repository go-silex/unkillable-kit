import { APIError, createAuthMiddleware } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import type { BetterAuthTables } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { isCredentialGeneration } from '../snapshot/hosted-principal'
import type { PasswordChange } from './session-generation'

/** Distinguishes this denial from unrelated Better Auth errors without exposing details. */
export class InactiveSessionError extends APIError {
  constructor() {
    super('UNAUTHORIZED', { message: 'Unauthorized' })
  }
}

type GenerationPreparation = {
  prepareSignIn(email: string): Promise<void>
  preparePasswordChange(change: PasswordChange): Promise<void>
}

/** `getSession` answering `null` for an inactive session, unless the caller asked for a response. */
export function withoutInactiveSession<T extends (...args: never[]) => unknown>(getSession: T): T {
  return new Proxy(getSession, {
    async apply(target, thisArg, args) {
      try {
        return await Reflect.apply(target, thisArg, args)
      } catch (error) {
        const options = args[0] as
          | { asResponse?: boolean; returnHeaders?: boolean; returnStatus?: boolean }
          | undefined
        const rawSession = !(options?.asResponse || options?.returnHeaders || options?.returnStatus)
        if (error instanceof InactiveSessionError && rawSession) return null
        throw error
      }
    },
  })
}

/** Preserve native inactive-account errors and prepare proof for credential writes. */
export function createSessionAccountGuard(
  db: KitRepoDb,
  { session, user }: BetterAuthTables,
  generation: GenerationPreparation,
) {
  return createAuthMiddleware(async (ctx) => {
    const token = await ctx.getSignedCookie(
      ctx.context.authCookies.sessionToken.name,
      ctx.context.secret,
    )
    if (token) {
      const [row] = await db
        .select({
          sessionId: session.id,
          userId: user.id,
          disabled: user.disabled,
          generation: user.credentialGeneration,
          stamp: session.credentialGeneration,
        })
        .from(session)
        .leftJoin(user, eq(user.id, session.userId))
        .where(eq(session.token, token))
        .limit(1)
      if (row && (!row.userId || row.disabled !== false)) throw new InactiveSessionError()
      if (
        ctx.path === '/change-password' &&
        row?.userId &&
        isCredentialGeneration(row.generation) &&
        row.generation === row.stamp
      ) {
        await generation.preparePasswordChange({
          sessionId: row.sessionId,
          userId: row.userId,
          generation: row.generation,
          revoke: ctx.body?.revokeOtherSessions === true,
        })
      }
    }
    if (ctx.path === '/sign-in/email' && typeof ctx.body?.email === 'string') {
      await generation.prepareSignIn(ctx.body.email)
    }
  })
}
