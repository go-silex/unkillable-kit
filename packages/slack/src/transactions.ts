import { and, eq, isNull, lte } from 'drizzle-orm'
import * as z from 'zod'
import { STATE_TTL_MS } from './config'
import { type SlackOAuthTransactionRow, slackOAuthTransactions } from './drizzle-schema'
import { randomToken, sha256Hex } from './encoding'
import type { SlackContext } from './store'
import type { SlackSessionActor } from './types'

export const purposeSchema = z.enum(['installation', 'user_link'])
export type SlackAuthorizationPurpose = z.infer<typeof purposeSchema>

/** Exactly `code` or `error` beside `state`. */
export const callbackSchema = z.union([
  z.strictObject({ state: z.string().max(64), code: z.string().regex(/^[!-~]{1,512}$/) }),
  z.strictObject({ state: z.string().max(64), error: z.string().min(1).max(128) }),
])
export type SlackCallback = Readonly<z.infer<typeof callbackSchema>>

export type BeginAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
}>
export type CompleteAuthorizationInput = Readonly<{
  actor: SlackSessionActor
  purpose: SlackAuthorizationPurpose
  callback: SlackCallback
}>

const tx = slackOAuthTransactions
/** 32 CSPRNG bytes as unpadded base64url. */
const STATE = /^[A-Za-z0-9_-]{43}$/

/** Binds the transaction to the Better Auth session ID without storing that ID. */
function sessionBinding(ctx: SlackContext, sessionId: string): Promise<string> {
  return sha256Hex(ctx.options.crypto, JSON.stringify(['@kit/slack', 'session', sessionId]))
}

export type Bound = Readonly<{
  installationId: string
  generation: number
  expectedTeamId: string
}>

/**
 * Persists a single-use transaction (state, and nonce for `user_link`) for 600 s and returns
 * the plaintext values for the authorization URL. Only their SHA-256 is stored.
 */
export async function openTransaction(
  ctx: SlackContext,
  actor: SlackSessionActor,
  purpose: SlackAuthorizationPurpose,
  bound: Bound | null,
): Promise<Readonly<{ state: string; nonce: string | null; expiresAt: number }>> {
  const { crypto } = ctx.options
  const now = ctx.options.now()
  const state = randomToken(crypto)
  const nonce = purpose === 'user_link' ? randomToken(crypto) : null
  // Expired transactions are inert; removing them wakes nothing.
  await ctx.db.delete(tx).where(and(eq(tx.orgId, actor.orgId), lte(tx.expiresAt, now)))
  await ctx.db.insert(tx).values({
    stateHash: await sha256Hex(crypto, state),
    purpose,
    orgId: actor.orgId,
    userId: actor.userId,
    sessionBindingHash: await sessionBinding(ctx, actor.sessionId),
    createdAt: now,
    expiresAt: now + STATE_TTL_MS,
    nonceHash: nonce === null ? null : await sha256Hex(crypto, nonce),
    installationId: bound?.installationId ?? null,
    generation: bound?.generation ?? null,
    expectedTeamId: bound?.expectedTeamId ?? null,
  })
  return { state, nonce, expiresAt: now + STATE_TTL_MS }
}

/**
 * Atomic single use by its owner: only the session, User, Organization and purpose that opened
 * the state can claim it, so a foreign presentation neither consumes nor burns it. A replayed,
 * foreign or expired state yields `null`. The claimed row stays until the flow ends: an
 * installation commit requires it, so a newer first install or a purge that deletes it cancels a
 * callback still exchanging its code.
 */
export async function consumeTransaction(
  ctx: SlackContext,
  actor: SlackSessionActor,
  purpose: SlackAuthorizationPurpose,
  state: string,
): Promise<SlackOAuthTransactionRow | null> {
  if (!STATE.test(state)) return null
  const now = ctx.options.now()
  const [row] = await ctx.db
    .update(tx)
    .set({ consumedAt: now })
    .where(
      and(
        eq(tx.stateHash, await sha256Hex(ctx.options.crypto, state)),
        eq(tx.purpose, purpose),
        eq(tx.orgId, actor.orgId),
        eq(tx.userId, actor.userId),
        eq(tx.sessionBindingHash, await sessionBinding(ctx, actor.sessionId)),
        isNull(tx.consumedAt),
      ),
    )
    .returning()
  if (row === undefined) return null
  // The claim may have crossed the deadline: judge expiry after it, not before the awaits.
  if (ctx.options.now() < row.expiresAt) return row
  await releaseTransaction(ctx, row)
  return null
}

/** Ends a claimed flow; a no-op once its commit or a cancellation already deleted the row. */
export async function releaseTransaction(
  ctx: SlackContext,
  row: SlackOAuthTransactionRow,
): Promise<void> {
  await ctx.db.delete(tx).where(eq(tx.stateHash, row.stateHash))
}
