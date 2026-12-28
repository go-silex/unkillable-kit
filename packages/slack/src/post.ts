import * as z from 'zod'
import { parseMessage } from './blocks'
import { type BotAccess, botCall, invalidResponse, openBot, settle } from './bot'
import { CHANNEL_ID } from './config'
import { permanent } from './failures'
import type { SlackResponse } from './http'
import { dropEmailHint, resolveIdentity, userInput } from './identity'
import type { SlackContext } from './store'
import type {
  SlackAddress,
  SlackInstallationRef,
  SlackMessage,
  SlackMessageMetadata,
  SlackOutcome,
  SlackReceipt,
} from './types'

/** Slack event types: letters, digits, underscore, hyphen. No prose and no period. */
const EVENT_TYPE = /^[A-Za-z0-9_-]{1,64}$/
/** Opaque correlation id. The same alphabet, so the field cannot carry message text. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{1,128}$/

const callerMetadata = z.strictObject({
  eventType: z.string().regex(EVENT_TYPE),
  id: z.string().regex(OPAQUE_ID),
})

const echoedMetadata = z.looseObject({
  event_type: z.string().regex(EVENT_TYPE),
  event_payload: z.looseObject({ id: z.string().regex(OPAQUE_ID) }),
})

/**
 * `undefined` means the caller omitted metadata. `null` is a refusal (`payload_invalid`).
 * A present value may carry only the event type and the opaque id.
 */
function parseMetadata(input: unknown): SlackMessageMetadata | null | undefined {
  if (input === undefined) return undefined
  const parsed = callerMetadata.safeParse(input)
  return parsed.success ? parsed.data : null
}

/** Provider metadata is returned only as event type and opaque id. Any other field is dropped. */
export function readMetadata(input: unknown): SlackMessageMetadata | null {
  const parsed = echoedMetadata.safeParse(input)
  if (!parsed.success) return null
  return { eventType: parsed.data.event_type, id: parsed.data.event_payload.id }
}

function metadataWire(metadata: SlackMessageMetadata): Readonly<{
  event_type: string
  event_payload: Readonly<{ id: string }>
}> {
  return { event_type: metadata.eventType, event_payload: { id: metadata.id } }
}

const address = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('channel'), slackChannelId: z.string().regex(CHANNEL_ID) }),
  z.strictObject({ kind: z.literal('user'), user: userInput }),
])
const opened = z.object({ channel: z.object({ id: z.string().regex(/^D[A-Z0-9]{2,63}$/) }) })
/** A Slack conversation ID and message timestamp (`seconds.micros`, kept as a string). */
export const receipt = z.object({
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

export async function postMessage(
  ctx: SlackContext,
  input: SlackInstallationRef &
    Readonly<{ address: SlackAddress; message: SlackMessage; metadata?: SlackMessageMetadata }>,
): Promise<SlackOutcome<SlackReceipt>> {
  const message = parseMessage(input.message)
  if (!message) return permanent('payload_invalid')
  const metadata = parseMetadata(input.metadata)
  if (metadata === null) return permanent('payload_invalid')
  const target = address.safeParse(input.address)
  if (!target.success) return permanent('destination_invalid')
  const access = await openBot(ctx, {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  })
  if (access.status !== 'ok') return access
  const destination =
    target.data.kind === 'channel'
      ? ({ status: 'ok', value: { channel: target.data.slackChannelId } } as const)
      : await userTarget(ctx, access.value, target.data.user)
  if (destination.status !== 'ok') return destination
  const response = await botCall(ctx, access.value, 'chat.postMessage', {
    json: {
      channel: destination.value.channel,
      text: message.text,
      ...(message.blocks ? { blocks: message.blocks } : {}),
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
      ...(metadata ? { metadata: metadataWire(metadata) } : {}),
    },
  })
  const result = await afterIdentityCall(ctx, access.value, response, destination.value.emailUserId)
  if (result.status !== 'ok') return result
  const body = receipt.safeParse(result.value)
  if (!body.success) return invalidResponse
  return { status: 'ok', value: { channelId: body.data.channel, ts: body.data.ts } }
}
