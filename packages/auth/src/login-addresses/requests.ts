/**
 * Pending requests and proof completion over the `login_addresses` set (ADR-0031 D3 rule 3, D4).
 * Internal Kit writers, reached only through the opt-in's holder operations.
 */
import { type AnyColumn, and, asc, eq, gt, type SQL, sql } from 'drizzle-orm'
import { baUser } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import { hashVerificationIdentifier } from '../verification-identifier'
import { type LoginAddressKind, loginAddress, loginAddressKey, loginAddressRequest } from './schema'

export type PendingLoginAddress = {
  address: string
  kind: LoginAddressKind
  /** Epoch milliseconds. */
  expiresAt: number
}

export type LoginAddressProofOutcome =
  | { ok: true; address: string; kind: LoginAddressKind }
  | { ok: false; reason: 'invalid' | 'unavailable' }

/** Verification identifier digest of a proof token (ADR-0002 D8); the token is never stored. */
export function loginAddressProofDigest(token: string): Promise<string> {
  return hashVerificationIdentifier(`login-address-proof:${token}`)
}

type RequestRef = { userId: AnyColumn | SQL; address: AnyColumn | SQL; kind: AnyColumn | SQL }

/**
 * The one test of whether a request is within its requester's own scope (D3 rule 4, D4 items 1
 * and 7): a primary request while its address is the requester's unverified primary; a secondary
 * request while the requester's primary is verified and the requester does not hold the address.
 * It reads only the requester's own rows: another User's hold is decided at completion alone.
 * Recording, listing and completion all apply it.
 */
function inHolderScope({ userId, address, kind }: RequestRef): SQL {
  return sql`(case ${kind}
    when 'primary' then exists (
      select 1 from "user" as u
        join login_address as p on p.user_id = u.id and p.kind = 'primary'
      where u.id = ${userId} and u.email_verified = 0 and p.address = ${address})
    else exists (select 1 from "user" as u where u.id = ${userId} and u.email_verified = 1)
      and not exists (
        select 1 from login_address as own where own.user_id = ${userId} and own.address = ${address})
    end)`
}

/**
 * Records the holder's request if it is in scope now, replacing any earlier one of the same User
 * (D3 rules 3 and 4). `false`: nothing recorded, and any earlier request kept.
 */
export async function recordLoginAddressRequest(
  db: KitRepoDb,
  request: PendingLoginAddress & { userId: string; proof: string },
): Promise<boolean> {
  const { userId, address, kind, proof, expiresAt } = request
  const createdAt = Date.now()
  const scope = inHolderScope({
    userId: sql`${userId}`,
    address: sql`${address}`,
    kind: sql`${kind}`,
  })
  const recorded = await db
    .insert(loginAddressRequest)
    .select(sql`select ${userId}, ${address}, ${kind}, ${proof}, ${expiresAt}, ${createdAt}
      where ${scope}`)
    .onConflictDoUpdate({
      target: loginAddressRequest.userId,
      set: { address, kind, proof, expiresAt, createdAt },
    })
    .returning({ userId: loginAddressRequest.userId })
  return recorded.length > 0
}

/**
 * The holder's addresses and live request, read in one batch so a proof committing meanwhile shows
 * either as pending or as verified (D6 `list`). Live: unexpired and in the holder's own scope. A
 * live request may still lose to another User at completion. `null`: no primary row.
 */
export async function readLoginAddressState(db: KitRepoDb, userId: string, now: number) {
  const [held, requests] = await db.batch([
    db
      .select({
        address: loginAddress.address,
        kind: loginAddress.kind,
        primaryVerified: baUser.emailVerified,
      })
      .from(loginAddress)
      .innerJoin(baUser, eq(baUser.id, loginAddress.userId))
      .where(eq(loginAddress.userId, userId))
      .orderBy(asc(loginAddress.createdAt), asc(loginAddress.address)),
    db
      .select({
        address: loginAddressRequest.address,
        kind: loginAddressRequest.kind,
        expiresAt: loginAddressRequest.expiresAt,
      })
      .from(loginAddressRequest)
      .where(
        and(
          eq(loginAddressRequest.userId, userId),
          gt(loginAddressRequest.expiresAt, now),
          inHolderScope(loginAddressRequest),
        ),
      )
      .limit(1),
  ])
  const primary = held.find((row) => row.kind === 'primary')
  if (!primary) return null
  return {
    primary: { address: primary.address, verified: primary.primaryVerified },
    secondaries: held.filter((row) => row.kind === 'secondary').map(({ address }) => ({ address })),
    pending: requests[0] ?? null,
  }
}

/** Whether the session acts for someone else: Impersonation or Organization representation. */
export async function isDelegatedSession(db: KitRepoDb, sessionId: string): Promise<boolean> {
  const rows = await db.all(sql`
    select 1 from impersonation_sessions where session_id = ${sessionId}
    union all
    select 1 from organization_representation_sessions where session_id = ${sessionId}
    limit 1`)
  return rows.length > 0
}

/**
 * Completes the request whose proof digest is `proof`, for `userId` only (D4 items 4 and 7). One
 * batch runs the ownership write, then consumes the request only when that write changed a row:
 * `changes()` counts the previous statement of the batch. Both writes need the request live and in
 * the holder's scope; a secondary also needs that no User holds the address. Otherwise nothing is
 * written, so a stale, foreign or losing proof never withdraws the current request.
 */
export async function completeLoginAddressProof(
  db: KitRepoDb,
  { userId, proof, now }: { userId: string; proof: string; now: number },
): Promise<LoginAddressProofOutcome> {
  const live = sql`login_address_request as r
    where r.proof = ${proof} and r.user_id = ${userId} and r.expires_at > ${now}
      and ${inHolderScope({ userId: sql`r.user_id`, address: sql`r.address`, kind: sql`r.kind` })}`
  const consume = db
    .delete(loginAddressRequest)
    .where(
      and(
        eq(loginAddressRequest.proof, proof),
        eq(loginAddressRequest.userId, userId),
        sql`changes() = 1`,
      ),
    )
  const [request] = await db
    .select({ kind: loginAddressRequest.kind })
    .from(loginAddressRequest)
    .where(
      and(
        eq(loginAddressRequest.proof, proof),
        eq(loginAddressRequest.userId, userId),
        gt(loginAddressRequest.expiresAt, now),
      ),
    )
    .limit(1)
  // The kind picks the write; both writes recheck the request, so a replacement in between
  // leaves nothing written.
  if (request?.kind === 'primary') {
    const [verified] = await db.batch([
      db
        .update(baUser)
        .set({ emailVerified: true, updatedAt: new Date(now) })
        .where(
          and(eq(baUser.id, userId), sql`exists (select 1 from ${live} and r.kind = 'primary')`),
        )
        .returning({ email: baUser.email }),
      consume,
    ])
    const address = verified[0] && loginAddressKey(verified[0].email)
    return address ? { ok: true, address, kind: 'primary' } : { ok: false, reason: 'invalid' }
  }
  const [added] = await db.batch([
    db
      .insert(loginAddress)
      .select(sql`
        select r.address, r.user_id, 'secondary', ${now} from ${live} and r.kind = 'secondary'
          and not exists (select 1 from login_address as held where held.address = r.address)`)
      .returning({ address: loginAddress.address }),
    consume,
  ])
  const [row] = added
  if (row) return { ok: true, address: row.address, kind: 'secondary' }
  return { ok: false, reason: await refusal(db, userId, proof, now) }
}

/**
 * Why nothing was written. `unavailable` only for the requester's own live secondary request whose
 * address another User holds; every other case is one undistinguished `invalid` (D4 item 3).
 */
async function refusal(
  db: KitRepoDb,
  userId: string,
  proof: string,
  now: number,
): Promise<'invalid' | 'unavailable'> {
  const [request] = await db
    .select({
      address: loginAddressRequest.address,
      kind: loginAddressRequest.kind,
      expiresAt: loginAddressRequest.expiresAt,
    })
    .from(loginAddressRequest)
    .where(and(eq(loginAddressRequest.proof, proof), eq(loginAddressRequest.userId, userId)))
    .limit(1)
  if (request?.kind !== 'secondary' || request.expiresAt <= now) return 'invalid'
  const [holder] = await db
    .select({ userId: loginAddress.userId })
    .from(loginAddress)
    .where(eq(loginAddress.address, request.address))
    .limit(1)
  if (!holder || holder.userId === userId) return 'invalid'
  return 'unavailable'
}
