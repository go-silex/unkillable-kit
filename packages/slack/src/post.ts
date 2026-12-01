import * as z from 'zod'
import { parseMessage } from './blocks'
import { type BotAccess, botCall, invalidResponse, openBot, settle } from './bot'
import { CHANNEL_ID } from './config'
import { permanent } from './failures'
import type { SlackResponse } from './http'
import { dropEmailHint, resolveIdentity, userInput } from './identity'
import { prepareChannelMention, sealCallerMessage } from './mention'
import type { SlackContext } from './store'
import type {
  SlackAddress,
  SlackInstallationRef,
  SlackMessage,
  SlackOutcome,
  SlackReceipt,
} from './types'

const mentionSubject = z.strictObject({
  user: userInput,
  name: z.string().max(256).nullable(),
})
const address = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('channel'),
    slackChannelId: z.string().regex(CHANNEL_ID),
    mention: mentionSubject.optional(),
  }),
  z.strictObject({ kind: z.literal('user'), user: userInput }),
])
const opened = z.object({ channel: z.object({ id: z.string().regex(/^D[A-Z0-9]{2,63}$/) }) })
/** A Slack conversation ID and message timestamp (`seconds.micros`, kept as a string). */
const receipt = z.object({
  channel: z.string().regex(/^[CGD][A-Z0-9]{2,63}$/),
  ts: z.string().regex(/^[0-9]{1,16}\.[0-9]{1,16}$/),
})

type Target = Readonly<{ channel: string; emailUserId?: string }>

/** Resolves the current identity in this attempt, then opens its DM. */
async function userTarget(
  ctx: SlackContext,
  access: BotAccess,
  user: Extract<SlackAddress, { kind: 'user' }>['user'],
): Promise<SlackOutcome<Target>> {
  const identity = await resolveIdentity(ctx, access, user)
  if (identity.status !== 'ok') return identity
  if (identity.value.kind !== 'linked') return permanent('identity_unavailable')
  const emailUserId = identity.value.source === 'email' ? user.id : undefined
  const response = await botCall(ctx, access, 'conversations.open', {
    form: { users: identity.value.slackUserId },
  })
  const result = await afterIdentityCall(ctx, access, response, emailUserId)
  if (result.status !== 'ok') return result
  const body = opened.safeParse(result.value)
  if (!body.success) return invalidResponse
  return { status: 'ok', value: { channel: body.data.channel.id, emailUserId } }
}

/** A refused identity drops the email hint; no second POST or lookup in this attempt. */
async function afterIdentityCall(
  ctx: SlackContext,
  access: BotAccess,
  response: SlackResponse,
  emailUserId: string | undefined,
) {
  const result = settle(response)
  if (result.status !== 'ok' && result.code === 'destination_invalid' && emailUserId)
    await dropEmailHint(ctx, access, emailUserId)
  return result
}

function carriesSlackId(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(carriesSlackId)
  return Object.entries(value).some(
    ([key, child]) => key === 'slackUserId' || key === 'slack_user_id' || carriesSlackId(child),
  )
}

function channelCarriesSlackId(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (!('kind' in value) || value.kind !== 'channel') return false
  return carriesSlackId(value)
}

export async function postMessage(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ address: SlackAddress; message: SlackMessage }>,
): Promise<SlackOutcome<SlackReceipt>> {
  const parsed = parseMessage(input.message)
  if (!parsed) return permanent('payload_invalid')
  if (channelCarriesSlackId(input.address)) return permanent('payload_invalid')
  const message = sealCallerMessage(parsed)
  if (!message) return permanent('payload_invalid')
  const target = address.safeParse(input.address)
  if (!target.success) return permanent('destination_invalid')
  const access = await openBot(ctx, {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  })
  if (access.status !== 'ok') return access
  const prepared =
    target.data.kind === 'channel'
      ? await prepareChannelMention(ctx, access.value, target.data.mention, message)
      : { status: 'ok' as const, value: { message, audit: null } }
  if (prepared.status !== 'ok') return prepared
  const destination =
    target.data.kind === 'channel'
      ? ({ status: 'ok', value: { channel: target.data.slackChannelId } } as const)
      : await userTarget(ctx, access.value, target.data.user)
  if (destination.status !== 'ok') return destination
  const outgoing = prepared.value.message
  const response = await botCall(ctx, access.value, 'chat.postMessage', {
    json: {
      channel: destination.value.channel,
      text: outgoing.text,
      ...(outgoing.blocks ? { blocks: outgoing.blocks } : {}),
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    },
  })
  const result = await afterIdentityCall(ctx, access.value, response, destination.value.emailUserId)
  if (result.status !== 'ok') return result
  const body = receipt.safeParse(result.value)
  if (!body.success) return invalidResponse
  if (prepared.value.audit) await ctx.emit(prepared.value.audit)
  return { status: 'ok', value: { channelId: body.data.channel, ts: body.data.ts } }
}
