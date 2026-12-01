import type { SlackInstallationRow } from './drizzle-schema'
import { classifyProviderError, permanent, retryable } from './failures'
import { callSlack, type SlackBody, type SlackMethod, type SlackResponse } from './http'
import { installationAt, moveInstallation, type SlackContext, type Transition } from './store'
import type { SlackAuditAction, SlackErrorCode, SlackInstallationRef, SlackOutcome } from './types'

export type BotAccess = Readonly<{
  ref: SlackInstallationRef
  row: SlackInstallationRow
  token: string
}>

type AuthOutcome = Readonly<{
  code: SlackErrorCode
  move: Transition
  action: SlackAuditAction
}>

/** Authentication answers of a bot call and the local transition each one proves. */
function authOutcome(error: string): AuthOutcome | null {
  switch (error) {
    case 'invalid_auth':
      // May be an IP restriction: the credential is suspended and kept, never presented as revoked.
      return {
        code: 'auth_indeterminate',
        move: { from: 'active', status: 'disconnecting', statusReason: 'auth_indeterminate' },
        action: 'slack.auth_disabled',
      }
    case 'token_revoked':
      return {
        code: 'auth_revoked',
        move: { from: 'active', status: 'revoked', statusReason: 'token_revoked' },
        action: 'slack.revoked',
      }
    case 'account_inactive':
      return {
        code: 'auth_revoked',
        move: { from: 'active', status: 'revoked', statusReason: 'account_inactive' },
        action: 'slack.auth_disabled',
      }
    case 'token_expired':
      return {
        code: 'token_expired',
        move: { from: 'active', status: 'revoked', statusReason: 'token_expired' },
        action: 'slack.auth_disabled',
      }
    default:
      return null
  }
}

/**
 * Loads the active installation at the expected generation and opens its credential.
 * The plaintext lives in the returned attempt object only.
 */
export async function openBot(
  ctx: SlackContext,
  ref: SlackInstallationRef,
): Promise<SlackOutcome<BotAccess>> {
  const row = await installationAt(ctx.db, ref)
  if (!(row?.status === 'active' && row.tokenCiphertextJson))
    return permanent('installation_unavailable')
  const token = await ctx.vault.open(row.tokenCiphertextJson, {
    orgId: ref.orgId,
    installationId: ref.installationId,
    teamId: row.teamId,
    generation: ref.generation,
  })
  if (token === null) return permanent('secret_unavailable')
  return { status: 'ok', value: { ref, row, token } }
}

/**
 * A bot call. An authentication answer moves this generation only (CAS) and audits once;
 * every other answer is returned for the caller to classify.
 */
export async function botCall(
  ctx: SlackContext,
  access: BotAccess,
  method: SlackMethod,
  body: SlackBody,
): Promise<SlackResponse> {
  // A suspension or disconnect committed since `openBot` stops every later call of the attempt.
  const current = await installationAt(ctx.db, access.ref)
  if (current?.status !== 'active')
    return { kind: 'failure', failure: permanent('installation_unavailable') }
  const response = await callSlack(
    ctx.options.fetch,
    method,
    { kind: 'bot', token: access.token },
    body,
  )
  if (response.kind !== 'error') return response
  const outcome = authOutcome(response.error)
  if (!outcome) return response
  if (await moveInstallation(ctx, access.ref, outcome.move))
    await ctx.emit({
      action: outcome.action,
      orgId: access.ref.orgId,
      installationId: access.ref.installationId,
      actorUserId: null,
      meta: {
        generation: access.ref.generation,
        reason: outcome.code,
        statusReason: outcome.move.statusReason,
      },
    })
  return { kind: 'failure', failure: permanent(outcome.code, response.error) }
}

/** `ok` body, transport failure, or a classified Slack error. */
export function settle(response: SlackResponse): SlackOutcome<Readonly<Record<string, unknown>>> {
  if (response.kind === 'ok') return { status: 'ok', value: response.body }
  if (response.kind === 'failure') return response.failure
  return classifyProviderError(response.error, response.retryAfterSeconds)
}

/** A 2xx answer without the expected fields is never a success. */
export const invalidResponse = retryable('invalid_response')
