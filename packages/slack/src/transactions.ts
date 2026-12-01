import { timingSafeEqualHex } from '@kit/auth'
import { and, eq, lte } from 'drizzle-orm'
import { STATE_TTL_MS } from './config'
import { type SlackOAuthTransactionRow, slackOAuthTransactions } from './drizzle-schema'
import { randomToken, sha256Hex } from './encoding'
import type { SlackContext } from './store'
import type { SlackAuthorizationPurpose, SlackSessionActor } from './types'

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
 * Atomic single use: the row is deleted whoever presents it, then judged. A replayed, expired,
 * foreign-session, foreign-User, foreign-Organization or wrong-purpose state yields `null`.
 */
export async function consumeTransaction(
  ctx: SlackContext,
  actor: SlackSessionActor,
  purpose: SlackAuthorizationPurpose,
  state: string,
): Promise<SlackOAuthTransactionRow | null> {
  if (!STATE.test(state)) return null
  const [row] = await ctx.db
    .delete(tx)
    .where(eq(tx.stateHash, await sha256Hex(ctx.options.crypto, state)))
    .returning()
  if (!row) return null
  const now = ctx.options.now()
  const sameSession = await timingSafeEqualHex(
    row.sessionBindingHash,
    await sessionBinding(ctx, actor.sessionId),
  )
  const valid =
    sameSession &&
    row.purpose === purpose &&
    row.orgId === actor.orgId &&
    row.userId === actor.userId &&
    now < row.expiresAt
  return valid ? row : null
}
