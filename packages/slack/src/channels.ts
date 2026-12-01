import * as z from 'zod'
import { botCall, invalidResponse, openBot, settle } from './bot'
import { CHANNEL_ID } from './config'
import { base64url, fromBase64url, fromUtf8, utf8 } from './encoding'
import { permanent } from './failures'
import type { SlackContext } from './store'
import type { SlackChannelView, SlackInstallationRef, SlackOutcome } from './types'

/** Slack's own cursor: printable ASCII, so JSON never expands it beyond 2 bytes per character. */
const SLACK_CURSOR = /^[!-~]{1,512}$/
/** Covers every App cursor the encoder produces from a UUID, a generation and a Slack cursor. */
const CURSOR_MAX = 2048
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
/** Opaque App cursor: this installation and generation, then Slack's cursor. */
const cursorTuple = z.tuple([z.string(), z.int(), z.string().regex(SLACK_CURSOR)])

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

/** Slack's cursor inside an opaque cursor; a stale or foreign reference is refused. */
function slackCursor(ref: SlackInstallationRef, cursor: string | undefined) {
  if (cursor === undefined) return { status: 'ok', value: undefined } as const
  const bytes = cursor.length <= CURSOR_MAX ? fromBase64url(cursor) : null
  let tuple: z.infer<typeof cursorTuple> | null = null
  try {
    tuple = bytes ? cursorTuple.parse(JSON.parse(fromUtf8(bytes))) : null
  } catch {
    tuple = null
  }
  if (!tuple) return permanent('payload_invalid')
  if (tuple[0] !== ref.installationId || tuple[1] !== ref.generation)
    return permanent('installation_unavailable')
  return { status: 'ok', value: tuple[2] } as const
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
  const cursor = slackCursor(ref, input.cursor)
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
      nextCursor:
        next === ''
          ? null
          : base64url(utf8(JSON.stringify([ref.installationId, ref.generation, next]))),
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
