import * as z from 'zod'
import { botCall, invalidResponse, openBot, settle } from './bot'
import { CHANNEL_ID } from './config'
import { SLACK_CURSOR, sealCursor, slackCursor } from './cursor'
import { permanent } from './failures'
import type { SlackContext } from './store'
import type { SlackChannelView, SlackInstallationRef, SlackOutcome } from './types'

const LIMIT_DEFAULT = 100
const LIMIT_MAX = 200

const conversation = z.object({
  id: z.string().regex(CHANNEL_ID),
  name: z.string().max(256),
  is_private: z.boolean(),
  is_archived: z.boolean(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
  is_member: z.boolean().optional(),
  is_shared: z.boolean().optional(),
  is_ext_shared: z.boolean().optional(),
  is_org_shared: z.boolean().optional(),
})
type Conversation = z.infer<typeof conversation>

/** IM/MPIM entries are dropped before parsing: they carry D IDs and no channel name. */
const direct = z.union([
  z.object({ is_im: z.literal(true) }),
  z.object({ is_mpim: z.literal(true) }),
])
const page = z.object({
  channels: z
    .array(z.unknown())
    .transform((items) => items.filter((c) => !direct.safeParse(c).success))
    .pipe(z.array(conversation)),
  response_metadata: z
    .object({ next_cursor: z.union([z.literal(''), z.string().regex(SLACK_CURSOR)]) })
    .optional(),
})

/** Archived, IM/MPIM and private channels the bot is not in are never addressable. */
function usable(c: Conversation): boolean {
  return !(c.is_archived || c.is_im || c.is_mpim || (c.is_private && c.is_member !== true))
}

function toView(c: Conversation): SlackChannelView {
  return {
    id: c.id,
    name: c.name,
    isPrivate: c.is_private,
    isShared: Boolean(c.is_shared || c.is_ext_shared || c.is_org_shared),
  }
}

/** One provider page of public and private channels; never the whole list for a keyset. */
export async function listChannels(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ cursor?: string; limit?: number }>,
): Promise<
  SlackOutcome<Readonly<{ items: readonly SlackChannelView[]; nextCursor: string | null }>>
> {
  const ref = {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  }
  const limit = input.limit ?? LIMIT_DEFAULT
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= LIMIT_MAX))
    return permanent('payload_invalid')
  const cursor = await slackCursor(ctx, ref, input.cursor, 'channels')
  if (cursor.status !== 'ok') return cursor
  const access = await openBot(ctx, ref)
  if (access.status !== 'ok') return access
  const form: Record<string, string> = {
    types: 'public_channel,private_channel',
    exclude_archived: 'true',
    limit: String(limit),
    ...(cursor.value === undefined ? {} : { cursor: cursor.value }),
  }
  const result = settle(await botCall(ctx, access.value, 'conversations.list', { form }))
  if (result.status !== 'ok') return result
  const body = page.safeParse(result.value)
  if (!body.success) return invalidResponse
  const next = body.data.response_metadata?.next_cursor ?? ''
  return {
    status: 'ok',
    value: {
      items: body.data.channels.filter(usable).map(toView),
      nextCursor: next === '' ? null : await sealCursor(ctx, ref, next, 'channels'),
    },
  }
}

/** `conversations.info` with the same installation's bot: refuses what cannot receive a post. */
export async function checkChannel(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ slackChannelId: string }>,
): Promise<SlackOutcome<SlackChannelView>> {
  if (typeof input.slackChannelId !== 'string' || !CHANNEL_ID.test(input.slackChannelId))
    return permanent('destination_invalid')
  const access = await openBot(ctx, {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  })
  if (access.status !== 'ok') return access
  const result = settle(
    await botCall(ctx, access.value, 'conversations.info', {
      form: { channel: input.slackChannelId },
    }),
  )
  if (result.status !== 'ok') return result
  const body = z.object({ channel: conversation }).safeParse(result.value)
  if (!body.success || body.data.channel.id !== input.slackChannelId) return invalidResponse
  if (!usable(body.data.channel)) return permanent('destination_invalid')
  return { status: 'ok', value: toView(body.data.channel) }
}

const typedChannel = z.object({
  id: z.string().regex(CHANNEL_ID),
  is_archived: z.boolean(),
  is_private: z.boolean(),
  is_channel: z.boolean(),
  is_group: z.boolean(),
  is_im: z.boolean(),
  is_mpim: z.boolean(),
  is_member: z.boolean().optional(),
})

function mentionable(channel: z.infer<typeof typedChannel>, id: string) {
  if (channel.id !== id) return 'invalid'
  if (channel.is_im || channel.is_mpim || channel.is_archived) return 'refused'
  if (!(channel.is_channel || channel.is_group)) return 'refused'
  if (channel.is_private && channel.is_member !== true) return 'refused'
  return 'ok'
}

/** Mention path only: a missing type flag is not proof the destination is a channel. */
export async function proveMentionChannel(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ channelId: string }>,
): Promise<SlackOutcome<true>> {
  const access = await openBot(ctx, input)
  if (access.status !== 'ok') return access
  const result = settle(
    await botCall(ctx, access.value, 'conversations.info', { form: { channel: input.channelId } }),
  )
  if (result.status !== 'ok') return result
  const body = z.object({ channel: typedChannel }).safeParse(result.value)
  if (!body.success) return invalidResponse
  const verdict = mentionable(body.data.channel, input.channelId)
  if (verdict === 'ok') return { status: 'ok', value: true }
  return verdict === 'invalid' ? invalidResponse : permanent('destination_invalid')
}
