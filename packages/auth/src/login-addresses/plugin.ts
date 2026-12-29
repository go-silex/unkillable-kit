/**
 * Holder operations on the Better Auth mount (ADR-0031 D4–D6, D8): `list`, `request`, `prove` and
 * `promote`. Composed only by the `loginAddresses` opt-in, with the rest of the lifecycle (D9).
 *
 * Each accepts only the holder's own browser session: a request with an `Authorization` header,
 * under Impersonation or under Organization representation is refused. Errors and logs carry
 * stable codes and User ids, never an address, token or link (D10).
 */
import { AppError } from '@kit/core'
import { assertSafeTokenHref, type TokenHrefPolicy } from '@kit/email'
import type { BetterAuthPlugin } from 'better-auth'
import {
  APIError,
  createAuthEndpoint,
  freshSessionMiddleware,
  requestPasswordReset,
  sessionMiddleware,
} from 'better-auth/api'
import { generateRandomString } from 'better-auth/crypto'
import * as z from 'zod'
import type { AuthEmailConfig, AuthEmailPort } from '../auth-email'
import { emailBudgetKey } from '../policy/email-budget'
import { BA_THROTTLE_LIMIT, BA_THROTTLE_WINDOW_MS } from '../repos/ba-throttle'
import type { KitRepoDb } from '../repos/db-type'
import { assertRateLimit } from '../repos/rate-limit'
import { promoteLoginAddress } from './promotion'
import {
  ADDRESS_PROOF_EXPIRES_IN_SEC,
  type AddressProofRenderer,
  sendAddressProofMail,
} from './proof-mail'
import {
  completeLoginAddressProof,
  isDelegatedSession,
  loginAddressProofDigest,
  readLoginAddressState,
  recordLoginAddressRequest,
} from './requests'
import { loginAddressKey } from './schema'

/** Proof sends per holder per {@link BA_THROTTLE_WINDOW_MS}, across addresses and sessions (D8). */
export const LOGIN_ADDRESS_PROOF_LIMIT = 5

export type LoginAddressProofDependencies = {
  db: KitRepoDb
  emailPort: AuthEmailPort
  emailConfig: AuthEmailConfig
  tokenHref: TokenHrefPolicy
  /** Dedicated proof renderer; the Kit template otherwise. `emailConfig.render` never gets a proof. */
  renderProof: AddressProofRenderer | undefined
}

type HolderContext = {
  headers?: Headers
  context: { session: { session: { id: string }; user: { id: string } } }
}

function refuse(
  status: 'BAD_REQUEST' | 'FORBIDDEN' | 'CONFLICT' | 'FAILED_DEPENDENCY',
  code: string,
  message: string,
): APIError {
  return new APIError(status, { code, message })
}

/** The signed-in holder, acting for themself through a browser session (D6). */
async function holder(ctx: HolderContext, db: KitRepoDb): Promise<string> {
  if (ctx.headers?.has('authorization')) {
    throw new APIError('UNAUTHORIZED', { code: 'UNAUTHORIZED', message: 'Unauthorized' })
  }
  const { session, user } = ctx.context.session
  if (await isDelegatedSession(db, session.id)) {
    throw refuse('FORBIDDEN', 'HOLDER_SESSION_REQUIRED', 'Only the holder can manage addresses')
  }
  return user.id
}

/**
 * The holder's addresses and live request, from both modules of the set in one read. Without
 * either module, or without the User's primary row, the set is not in force: fail closed (D10).
 */
async function holderState(db: KitRepoDb, userId: string) {
  const state = await readLoginAddressState(db, userId, Date.now())
  if (!state) throw new Error('login address store unavailable')
  return state
}

const ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
/**
 * The Kit's mail syntax: a dot-atom local part of at most 64 characters, `@`, and a host of two or
 * more letter, digit and hyphen labels, at most 254 in all. Quoted local parts and address literals
 * are not supported. It is a subset of both the D3 supported set and the transport's mailbox check.
 */
const SUPPORTED_ADDRESS = new RegExp(
  `^(?=.{1,254}$)(?=[^@]{1,64}@)${ATOM}(?:\\.${ATOM})*@${LABEL}(?:\\.${LABEL})+$`,
  'i',
)
/**
 * The e-mail check of the Better Auth routes the opt-in signs in through, taken from its reset
 * route: password sign-in and magic links apply the same Zod `email()`.
 */
const SIGN_IN_ADDRESS = requestPasswordReset.options.body.shape.email

/**
 * The stored form (D3) of a new login address, for request and promote (D6 `ADDRESS_INVALID`):
 * trimmed, then held to both the mail syntax and the sign-in routes' check before lower-casing, so
 * every address a holder proves or promotes reaches password sign-in, magic links and reset (D7).
 * `null` for any other address, held or not.
 */
function loginAddressInput(email: string): string | null {
  const trimmed = email.trim()
  return SUPPORTED_ADDRESS.test(trimmed) && SIGN_IN_ADDRESS.safeParse(trimmed).success
    ? loginAddressKey(trimmed)
    : null
}

/** The normalized address the holder may request now, and its kind (D3, D4 items 1 and 2). */
async function requestable(db: KitRepoDb, userId: string, email: string) {
  const address = loginAddressInput(email)
  if (address === null) throw refuse('BAD_REQUEST', 'ADDRESS_INVALID', 'The address is not valid')
  // Read before any send, so a store without the request module sends nothing (D10).
  const own = await holderState(db, userId)
  if (!own.primary.verified) {
    if (address === own.primary.address) return { address, kind: 'primary' as const }
    throw refuse('FORBIDDEN', 'PRIMARY_NOT_VERIFIED', 'Verify the primary address first')
  }
  if (
    address === own.primary.address ||
    own.secondaries.some((secondary) => secondary.address === address)
  ) {
    throw refuse('CONFLICT', 'ADDRESS_ALREADY_HELD', 'The address is already verified')
  }
  return { address, kind: 'secondary' as const }
}

/** The App confirmation page with the token, held to the token-link origin policy. */
function proofLink(callbackURL: string, baseURL: string, token: string, policy: TokenHrefPolicy) {
  try {
    const link = new URL(callbackURL, baseURL)
    link.searchParams.set('token', token)
    return assertSafeTokenHref(link.href, policy)
  } catch {
    throw refuse('FORBIDDEN', 'INVALID_CALLBACK_URL', 'Invalid callbackURL')
  }
}

/**
 * Spends the holder's proof budget, then the e-mail bucket of the requested address that sign-in
 * mail shares (D8). The front throttle never lists this route, which only the opt-in mounts.
 */
async function spendProofBudgets(db: KitRepoDb, userId: string, address: string): Promise<void> {
  try {
    await assertRateLimit(
      db,
      `ba-auth-address-proof:${userId}`,
      LOGIN_ADDRESS_PROOF_LIMIT,
      BA_THROTTLE_WINDOW_MS,
    )
    await assertRateLimit(
      db,
      await emailBudgetKey(address),
      BA_THROTTLE_LIMIT,
      BA_THROTTLE_WINDOW_MS,
    )
  } catch (error) {
    if (!(error instanceof AppError && error.code === 'RATE_LIMITED')) throw error
    const { retryAfterSeconds } = (error.details ?? {}) as { retryAfterSeconds?: number }
    throw new APIError(
      'TOO_MANY_REQUESTS',
      { code: 'RATE_LIMITED', message: 'Too many requests' },
      { 'retry-after': String(retryAfterSeconds ?? Math.ceil(BA_THROTTLE_WINDOW_MS / 1000)) },
    )
  }
}

export function loginAddressProofPlugin(deps: LoginAddressProofDependencies) {
  const { db } = deps
  return {
    id: 'kit-login-address-proofs',
    endpoints: {
      listLoginAddresses: createAuthEndpoint(
        '/login-addresses',
        { method: 'GET', use: [sessionMiddleware], requireHeaders: true },
        async (ctx) => {
          return ctx.json(await holderState(db, await holder(ctx, db)))
        },
      ),
      requestLoginAddress: createAuthEndpoint(
        '/login-addresses/request',
        {
          method: 'POST',
          use: [freshSessionMiddleware],
          requireHeaders: true,
          body: z.object({ email: z.string(), callbackURL: z.string() }),
        },
        async (ctx) => {
          const userId = await holder(ctx, db)
          const { address, kind } = await requestable(db, userId, ctx.body.email)
          const token = generateRandomString(32, 'a-z', 'A-Z', '0-9')
          const url = proofLink(ctx.body.callbackURL, ctx.context.baseURL, token, deps.tokenHref)
          await spendProofBudgets(db, userId, address)
          const proof = await loginAddressProofDigest(token)
          const expiresAt = Date.now() + ADDRESS_PROOF_EXPIRES_IN_SEC * 1000
          try {
            await sendAddressProofMail(deps.emailPort, {
              email: address,
              url,
              emailConfig: deps.emailConfig,
              render: deps.renderProof,
              ...deps.tokenHref,
            })
          } catch {
            // Recorded only once sent: a refused or failed send leaves no redeemable request and
            // keeps the earlier one (D4 item 6). A 4xx, so the mount keeps the code (D6).
            console.warn(
              JSON.stringify({ level: 'warn', msg: 'login_address_proof_send_failed', userId }),
            )
            throw refuse('FAILED_DEPENDENCY', 'ADDRESS_PROOF_SEND_FAILED', 'The proof was not sent')
          }
          if (!(await recordLoginAddressRequest(db, { userId, address, kind, proof, expiresAt }))) {
            // Out of scope by now: in Kit flows, only because the holder verified the address
            // during the send, by an earlier proof or, for the primary, a magic link (D3 rule 4).
            throw refuse('CONFLICT', 'ADDRESS_ALREADY_HELD', 'The address is already verified')
          }
          return ctx.json({ pending: { address, kind, expiresAt } })
        },
      ),
      proveLoginAddress: createAuthEndpoint(
        '/login-addresses/prove',
        {
          method: 'POST',
          use: [sessionMiddleware],
          requireHeaders: true,
          body: z.object({ token: z.string().min(1).max(256) }),
        },
        async (ctx) => {
          const userId = await holder(ctx, db)
          const outcome = await completeLoginAddressProof(db, {
            userId,
            proof: await loginAddressProofDigest(ctx.body.token),
            now: Date.now(),
          })
          if (outcome.ok) {
            return ctx.json({ address: outcome.address, kind: outcome.kind, verified: true })
          }
          if (outcome.reason === 'unavailable') {
            throw refuse('CONFLICT', 'ADDRESS_UNAVAILABLE', 'The address is not available')
          }
          throw refuse('BAD_REQUEST', 'ADDRESS_PROOF_INVALID', 'The proof is not valid')
        },
      ),
      promoteLoginAddress: createAuthEndpoint(
        '/login-addresses/promote',
        {
          method: 'POST',
          use: [freshSessionMiddleware],
          requireHeaders: true,
          body: z.object({ email: z.string() }),
        },
        async (ctx) => {
          const userId = await holder(ctx, db)
          // Request's syntax: an address no holder could add is refused, even one held before.
          const address = loginAddressInput(ctx.body.email)
          if (!address) throw refuse('BAD_REQUEST', 'ADDRESS_INVALID', 'The address is not valid')
          // The state request reads: without both modules of the set, nothing is promoted (D9, D10).
          const own = await holderState(db, userId)
          if (!own.primary.verified) {
            throw refuse('FORBIDDEN', 'PRIMARY_NOT_VERIFIED', 'Verify the primary address first')
          }
          if (own.secondaries.some((held) => held.address === address)) {
            // The write checks every condition again; this read only answers clearly.
            const outcome = await promoteLoginAddress(db, { userId, address, now: Date.now() })
            if (outcome.ok)
              return ctx.json({ address: outcome.address, kind: 'primary', verified: true })
            if (outcome.reason === 'recovery-in-progress') {
              // Temporary: a reset is being handed to its primary; nothing was written (D7).
              throw refuse('CONFLICT', 'RECOVERY_IN_PROGRESS', 'A password reset is in progress')
            }
          }
          // Not, or no longer, a secondary of this verified holder. Never says who holds it (D6).
          throw refuse(
            'CONFLICT',
            'ADDRESS_NOT_SECONDARY',
            'The address is not a verified secondary',
          )
        },
      ),
    },
  } satisfies BetterAuthPlugin
}
