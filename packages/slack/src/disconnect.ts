import * as z from 'zod'
import { classifyProviderError, permanent, retryable } from './failures'
import { callSlack } from './http'
import { installationAt, moveInstallation, purgeInstallation, type SlackContext } from './store'
import type { SlackInstallationRef, SlackOutcome } from './types'

type Disconnected = SlackOutcome<Readonly<{ disconnected: true }>>

/** `auth.revoke` answers that prove the credential is unusable: local termination is idempotent. */
const UNUSABLE = new Set(['token_revoked', 'account_inactive', 'token_expired'])

const revoked = z.object({ revoked: z.literal(true) })

async function terminate(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  actorUserId: string,
): Promise<Disconnected> {
  if (!(await purgeInstallation(ctx, ref))) return permanent('installation_unavailable')
  await ctx.emit({
    action: 'slack.disconnected',
    orgId: ref.orgId,
    installationId: ref.installationId,
    actorUserId,
    meta: { generation: ref.generation },
  })
  return { status: 'ok', value: { disconnected: true } }
}

/** `invalid_auth` on revocation: kept `disconnecting`, reason `auth_indeterminate`, audited once. */
async function indeterminate(ctx: SlackContext, ref: SlackInstallationRef): Promise<Disconnected> {
  const moved = await moveInstallation(ctx, ref, {
    from: 'disconnecting',
    fromReason: 'revocation_requested',
    status: 'disconnecting',
    statusReason: 'auth_indeterminate',
  })
  if (moved)
    await ctx.emit({
      action: 'slack.auth_disabled',
      orgId: ref.orgId,
      installationId: ref.installationId,
      actorUserId: null,
      meta: {
        generation: ref.generation,
        reason: 'auth_indeterminate',
        statusReason: 'auth_indeterminate',
      },
    })
  return permanent('auth_indeterminate', 'invalid_auth')
}

/**
 * One explicit revocation attempt with the retained credential. Only `revoked:true` or a proven
 * unusable credential ends the connection; an outage or an inconclusive answer keeps it
 * `disconnecting`, sends disabled, for a later explicit admin retry. Nothing retries on its own.
 */
async function revoke(
  ctx: SlackContext,
  ref: SlackInstallationRef,
  actorUserId: string,
): Promise<Disconnected> {
  const row = await installationAt(ctx.db, ref)
  if (!(row?.status === 'disconnecting' && row.tokenCiphertextJson))
    return permanent('installation_unavailable')
  // Decrypting a `disconnecting` credential is allowed for this revocation only, never to post.
  const token = await ctx.vault.open(row.tokenCiphertextJson, {
    orgId: ref.orgId,
    installationId: ref.installationId,
    teamId: row.teamId,
    generation: ref.generation,
  })
  if (token === null) return permanent('secret_unavailable')
  const response = await callSlack(
    ctx.options.fetch,
    'auth.revoke',
    { kind: 'bot', token },
    { form: {} },
  )
  if (response.kind === 'failure') return response.failure
  if (response.kind === 'ok')
    return revoked.safeParse(response.body).success
      ? terminate(ctx, ref, actorUserId)
      : retryable('invalid_response')
  if (UNUSABLE.has(response.error)) return terminate(ctx, ref, actorUserId)
  if (response.error === 'invalid_auth') return indeterminate(ctx, ref)
  return classifyProviderError(response.error, response.retryAfterSeconds)
}

/**
 * Admin disconnection of `(orgId, installationId, generation)`: `active` first moves to
 * `disconnecting/revocation_requested` (same generation and AAD), then revocation is attempted;
 * `disconnecting` retries the revocation; `revoked` terminates locally.
 */
export async function disconnect(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ actorUserId: string }>,
): Promise<Disconnected> {
  const ref = {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  }
  const row = await installationAt(ctx.db, ref)
  if (!row) return permanent('installation_unavailable')
  if (row.status === 'revoked') return terminate(ctx, ref, input.actorUserId)
  if (row.status === 'active') {
    const requested = await moveInstallation(ctx, ref, {
      from: 'active',
      status: 'disconnecting',
      statusReason: 'revocation_requested',
    })
    if (!requested) return permanent('installation_unavailable')
    await ctx.emit({
      action: 'slack.disconnect_requested',
      orgId: ref.orgId,
      installationId: ref.installationId,
      actorUserId: input.actorUserId,
      meta: { generation: ref.generation },
    })
  }
  return revoke(ctx, ref, input.actorUserId)
}
