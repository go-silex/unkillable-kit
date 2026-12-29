import * as z from 'zod'
import { OAUTH_AUTHORIZE_URL, SLACK_ID } from '../config'
import {
  classifyProviderError,
  EXCHANGE_CONFIG,
  EXCHANGE_FLOW,
  permanent,
  retryable,
} from '../failures'
import { callSlack, type SlackResponse } from '../http'
import type { SlackOutcome } from '../types'
import { createVault } from '../vault'
import {
  type HuddleCall,
  type HuddleGrant,
  type HuddleSubject,
  type SlackHuddlesOptions,
  subjectSchema,
} from './types'

const SCOPES = [
  'files:read',
  'im:read',
  'im:history',
  'mpim:read',
  'mpim:history',
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
] as const
const access = z.object({
  app_id: z.string(),
  team: z.object({ id: z.string() }),
  is_enterprise_install: z.literal(false),
  enterprise: z.null(),
  authed_user: z.object({
    id: z.string(),
    access_token: z.string().min(1).max(512),
    scope: z.string().max(4096),
    token_type: z.literal('user'),
  }),
})

function subjectOf(value: HuddleSubject): HuddleSubject | null {
  const parsed = subjectSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function outcome(response: SlackResponse): SlackOutcome<Readonly<Record<string, unknown>>> {
  if (response.kind === 'failure') return response.failure
  if (response.kind === 'error') {
    if (response.error === 'invalid_auth') return permanent('auth_indeterminate')
    if (response.error === 'token_revoked' || response.error === 'account_inactive')
      return permanent('auth_revoked')
    if (response.error === 'token_expired') return permanent('token_expired')
    return classifyProviderError(response.error, response.retryAfterSeconds)
  }
  return { status: 'ok', value: response.body }
}

function validateGrant(
  body: Readonly<Record<string, unknown>>,
  subject: HuddleSubject,
  expectedAppId: string,
): SlackOutcome<string> {
  const parsed = access.safeParse(body)
  if (!parsed.success) return permanent('invalid_response')
  const data = parsed.data
  if (
    body.access_token !== undefined ||
    body.refresh_token !== undefined ||
    body.expires_in !== undefined ||
    (typeof body.authed_user === 'object' &&
      body.authed_user !== null &&
      ('refresh_token' in body.authed_user || 'expires_in' in body.authed_user))
  )
    return permanent('configuration_invalid')
  if (data.app_id !== expectedAppId) return permanent('configuration_invalid')
  if (data.team.id !== subject.teamId || data.authed_user.id !== subject.slackUserId)
    return permanent('identity_invalid')
  const scopes = new Set(data.authed_user.scope.split(','))
  if (!SCOPES.every((scope) => scopes.has(scope))) return permanent('missing_scope')
  return { status: 'ok', value: data.authed_user.access_token }
}

export function personalOAuth(options: SlackHuddlesOptions) {
  // Reuse the bot vault with a distinct domain and every personal identity in its AAD.
  const vault = (subject: HuddleSubject) =>
    createVault(
      options.keyring,
      options.crypto,
      JSON.stringify([
        'huddle-user-token',
        options.deploymentId,
        subject.userId,
        subject.slackUserId,
        subject.membershipId,
        subject.consentId,
      ]),
    )
  const open = async (grant: HuddleGrant) => {
    const subject = subjectOf(grant)
    if (!subject || typeof grant.ciphertext !== 'string') return null
    const token = await vault(subject).open(grant.ciphertext, subject)
    return token === null ? null : { subject, token }
  }
  return {
    authorize(input: Readonly<{ state: string; teamId: string }>): string {
      if (!(input.state && SLACK_ID.test(input.teamId)))
        throw new Error('@kit/slack: invalid authorization input')
      const url = new URL(OAUTH_AUTHORIZE_URL)
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        state: input.state,
        team: input.teamId,
        user_scope: SCOPES.join(','),
      }).toString()
      return url.toString()
    },
    async connect(input: HuddleSubject, code: string): Promise<SlackOutcome<HuddleGrant>> {
      const subject = subjectOf(input)
      if (!subject || typeof code !== 'string' || !code) return permanent('flow_invalid')
      const response = await callSlack(
        options.fetch,
        'oauth.v2.access',
        { kind: 'client', clientId: options.clientId, clientSecret: options.clientSecret },
        { form: { code, redirect_uri: options.redirectUri } },
      )
      if (response.kind === 'error' && EXCHANGE_FLOW.has(response.error))
        return permanent('flow_invalid', response.error)
      if (response.kind === 'error' && EXCHANGE_CONFIG.has(response.error))
        return permanent('configuration_invalid', response.error)
      const result = outcome(response)
      // A claimed code must never be retried after any exchange response.
      if (result.status !== 'ok') return permanent(result.code, result.providerCode)
      const token = validateGrant(result.value, subject, options.expectedAppId)
      if (token.status !== 'ok') return token
      try {
        return {
          status: 'ok',
          value: {
            ...subject,
            ciphertext: await vault(subject).seal(token.value, subject),
          },
        }
      } catch {
        return permanent('secret_unavailable')
      }
    },
    async revoke(grant: HuddleGrant): Promise<SlackOutcome<true>> {
      const access = await open(grant)
      if (!access) return permanent('secret_unavailable')
      const result = outcome(
        await callSlack(
          options.fetch,
          'auth.revoke',
          { kind: 'bot', token: access.token },
          { form: {} },
        ),
      )
      if (result.status !== 'ok') return result
      return result.value.revoked === true
        ? { status: 'ok', value: true }
        : retryable('invalid_response')
    },
    async call<T>(
      grant: HuddleGrant,
      run: (call: HuddleCall, subject: HuddleSubject) => Promise<SlackOutcome<T>>,
      signal?: AbortSignal,
    ): Promise<SlackOutcome<T>> {
      const access = await open(grant)
      if (!access) return permanent('secret_unavailable')
      const call: HuddleCall = async (method, form) => {
        if (signal?.aborted) return retryable('network_error')
        try {
          if (!(await options.isActive(access.subject)))
            return permanent('installation_unavailable')
        } catch {
          return retryable('provider_unavailable')
        }
        return outcome(
          await callSlack(
            options.fetch,
            method,
            { kind: 'bot', token: access.token },
            { form },
            signal,
          ),
        )
      }
      return run(call, access.subject)
    },
  }
}
