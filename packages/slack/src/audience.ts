import * as z from 'zod'
import { type BotAccess, botCall, openBot, settle } from './bot'
import { readUsableChannel, SLACK_CURSOR } from './channels'
import { CHANNEL_ID, SLACK_ID } from './config'
import { installationAt, type SlackContext } from './store'
import type { SlackChannelAudienceOutcome, SlackFailure, SlackInstallationRef } from './types'

const MAX_PAGES = 3
const MAX_MEMBERS = 25

const pageMetadata = z.object({
  response_metadata: z
    .object({ next_cursor: z.union([z.literal(''), z.string().regex(SLACK_CURSOR)]).nullish() })
    .optional(),
  has_more: z.boolean().optional(),
})

// Parse only classification facts, never the member's profile.
const memberInfo = z.object({
  user: z.object({
    id: z.string().regex(SLACK_ID),
    team_id: z.string().regex(SLACK_ID).optional(),
    deleted: z.boolean().optional(),
    is_bot: z.boolean().optional(),
    is_external: z.boolean().optional(),
    is_stranger: z.boolean().optional(),
    is_restricted: z.boolean().optional(),
    is_ultra_restricted: z.boolean().optional(),
  }),
})

const incomplete = { status: 'retryable', code: 'audience_unreadable' } as const
const unreadable = { status: 'permanent', code: 'audience_unreadable' } as const
const tooLarge = { status: 'permanent', code: 'audience_too_large' } as const
const external = { status: 'permanent', code: 'external_member' } as const
const guest = { status: 'permanent', code: 'guest_member' } as const

type Refusal = Exclude<SlackChannelAudienceOutcome, { status: 'ok' }>

function refuseRead(failure: SlackFailure): Refusal {
  if (failure.status === 'permanent') return unreadable
  if (failure.retryAfterSeconds === undefined) return incomplete
  return { ...incomplete, retryAfterSeconds: failure.retryAfterSeconds }
}

function appendMembers(members: Set<string>, ids: unknown): Refusal | undefined {
  if (!Array.isArray(ids)) return incomplete
  if (members.size + ids.length > MAX_MEMBERS) return tooLarge
  for (const id of ids) {
    if (typeof id !== 'string' || !SLACK_ID.test(id) || members.has(id)) return incomplete
    members.add(id)
  }
}

/** Validates the page before handing its cursor back to the bounded traversal. */
async function readMembersPage(
  ctx: SlackContext,
  access: BotAccess,
  form: Record<string, string>,
  members: Set<string>,
) {
  const result = settle(await botCall(ctx, access, 'conversations.members', { form }))
  if (result.status !== 'ok') return refuseRead(result)
  const metadata = pageMetadata.safeParse(result.value)
  if (!metadata.success) return incomplete
  const refusal = appendMembers(members, result.value.members)
  if (refusal) return refusal
  const next = metadata.data.response_metadata?.next_cursor || null
  if (!next && metadata.data.has_more) return incomplete
  return { status: 'ok', value: next } as const
}

async function listMembers(ctx: SlackContext, access: BotAccess, channel: string) {
  const members = new Set<string>()
  const cursors = new Set<string>()
  const form: Record<string, string> = { channel, limit: String(MAX_MEMBERS) }
  for (let page = 1; ; page++) {
    const result = await readMembersPage(ctx, access, form, members)
    if (result.status !== 'ok') return result
    const next = result.value
    if (next === null) return { status: 'ok', value: members } as const
    if (cursors.has(next)) return incomplete
    if (page === MAX_PAGES || members.size === MAX_MEMBERS) return tooLarge
    cursors.add(next)
    form.cursor = next
  }
}

async function checkMember(
  ctx: SlackContext,
  access: BotAccess,
  id: string,
): Promise<Refusal | null> {
  const response = settle(await botCall(ctx, access, 'users.info', { form: { user: id } }))
  if (response.status !== 'ok') return refuseRead(response)
  const parsed = memberInfo.safeParse(response.value)
  if (!parsed.success || parsed.data.user.id !== id) return incomplete
  return classifyMember(parsed.data.user, access.row)
}

function classifyMember(
  user: z.infer<typeof memberInfo>['user'],
  { teamId, botUserId }: BotAccess['row'],
): Refusal | null {
  if (user.is_stranger || user.is_external || (user.team_id && user.team_id !== teamId))
    return external
  if (user.is_restricted || user.is_ultra_restricted) return guest
  if (user.team_id !== teamId) return incomplete
  if (user.deleted) return unreadable
  if (user.id === botUserId) return user.is_bot === true ? null : incomplete
  if (user.is_bot === true) return unreadable
  return user.is_bot === false && user.is_restricted === false && user.is_ultra_restricted === false
    ? null
    : incomplete
}

export async function checkChannelAudience(
  ctx: SlackContext,
  {
    slackChannelId,
    orgId,
    installationId,
    generation,
  }: SlackInstallationRef & Readonly<{ slackChannelId: string }>,
): Promise<SlackChannelAudienceOutcome> {
  if (typeof slackChannelId !== 'string' || !CHANNEL_ID.test(slackChannelId)) return unreadable
  const ref = { orgId, installationId, generation }
  const access = await openBot(ctx, ref)
  if (access.status !== 'ok') return refuseRead(access)
  const checked = await readUsableChannel(ctx, access.value, slackChannelId)
  if (checked.status !== 'ok') return refuseRead(checked)
  const channel = checked.value
  if (
    channel.is_shared ||
    channel.is_ext_shared ||
    channel.is_ext_ws_shared ||
    channel.is_org_shared ||
    channel.is_pending_ext_shared
  ) {
    return external
  }
  const isChannel = channel.is_channel || (channel.is_group && channel.is_mpim === false)
  if (channel.is_shared !== false || !isChannel) return incomplete

  const members = await listMembers(ctx, access.value, slackChannelId)
  if (members.status !== 'ok') return members
  for (const id of members.value) {
    const refusal = await checkMember(ctx, access.value, id)
    if (refusal) return refusal
  }
  // The generation may have changed while the last provider answer was in flight.
  if ((await installationAt(ctx.db, ref))?.status !== 'active') return unreadable
  return { status: 'ok', value: { kind: 'internal_only' } }
}
