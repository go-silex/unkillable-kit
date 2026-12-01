import { normalizeEmail } from '@kit/auth'
import * as z from 'zod'
import { type BotAccess, botCall, invalidResponse, settle } from './bot'
import { SLACK_ID } from './config'
import { resolveIdentity } from './identity'
import type { SlackContext } from './store'
import type {
  SlackAuditEvent,
  SlackBlock,
  SlackFailure,
  SlackInstallationRef,
  SlackMention,
  SlackMessage,
  SlackOutcome,
  SlackText,
} from './types'

const USER_ID = /^U[A-Z0-9]{1,63}$/
const TEXT_MAX = 4_000
const SECTION_MAX = 3_000
const BLOCK_MAX = 50
const GONE = new Set(['user_not_found', 'user_not_visible'])

type MentionLabel = Readonly<{
  subjectUserId: string
  mentioned: boolean
  text: string
}>

const activeHuman = z.object({
  user: z.object({
    id: z.string().regex(USER_ID),
    team_id: z.string(),
    deleted: z.boolean(),
    is_bot: z.boolean(),
    is_app_user: z.boolean(),
    profile: z.object({ email: z.string().optional() }).optional(),
  }),
})

/** Same `&`, `<` and `>` replacements as `escapeSlackText`. */
function escapeName(name: string): string {
  return name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function displayName(mention: SlackMention): string {
  const name = mention.name?.trim() ?? ''
  const email = mention.user.email?.trim() ?? ''
  if (name === '' || (email !== '' && name.toLowerCase().includes(email.toLowerCase()))) return ''
  return escapeName(name)
}

function fallback(mention: SlackMention): SlackOutcome<MentionLabel> {
  return {
    status: 'ok',
    value: { subjectUserId: mention.user.id, mentioned: false, text: displayName(mention) },
  }
}

function rejected(failure: SlackFailure): boolean {
  return (
    failure.status === 'permanent' &&
    (failure.code === 'destination_invalid' || failure.code === 'identity_unavailable')
  )
}

function mentioned(mention: SlackMention, slackUserId: string): SlackOutcome<MentionLabel> {
  if (!USER_ID.test(slackUserId)) return fallback(mention)
  return {
    status: 'ok',
    value: { subjectUserId: mention.user.id, mentioned: true, text: `<@${slackUserId}>` },
  }
}

function stillOwnsEmail(
  profile: Readonly<{ email?: string }> | undefined,
  email: string | null,
): boolean {
  if (email === null) return true
  const current = profile?.email
  return current !== undefined && normalizeEmail(current) === email
}

async function confirmMention(
  ctx: SlackContext,
  access: BotAccess,
  slackUserId: string,
  email: string | null,
): Promise<SlackOutcome<boolean>> {
  if (!SLACK_ID.test(slackUserId)) return { status: 'ok', value: false }
  const response = await botCall(ctx, access, 'users.info', { form: { user: slackUserId } })
  if (response.kind === 'error' && GONE.has(response.error)) return { status: 'ok', value: false }
  const result = settle(response)
  if (result.status !== 'ok') return result
  const body = activeHuman.safeParse(result.value)
  if (!body.success) return invalidResponse
  const user = body.data.user
  const same =
    user.id === slackUserId &&
    user.team_id === access.row.teamId &&
    !user.deleted &&
    !user.is_bot &&
    !user.is_app_user &&
    stillOwnsEmail(user.profile, email)
  return { status: 'ok', value: same }
}

/** OIDC, else a verified email, then `users.info` in this attempt. The label never contains the email. */
async function mentionLabel(
  ctx: SlackContext,
  access: BotAccess,
  mention: SlackMention,
): Promise<SlackOutcome<MentionLabel>> {
  const identity = await resolveIdentity(ctx, access, mention.user)
  if (identity.status !== 'ok') return rejected(identity) ? fallback(mention) : identity
  if (identity.value.kind !== 'linked') return fallback(mention)
  const email = identity.value.source === 'email' ? normalizeEmail(mention.user.email ?? '') : null
  const confirmed = await confirmMention(ctx, access, identity.value.slackUserId, email)
  if (confirmed.status !== 'ok') return confirmed
  if (!confirmed.value) return fallback(mention)
  return mentioned(mention, identity.value.slackUserId)
}

function head(text: string, max: number): string {
  const sliced = text.slice(0, max)
  const last = sliced.charCodeAt(sliced.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced
}

function tail(text: string, max: number): string {
  const sliced = text.slice(Math.max(0, text.length - max))
  const first = sliced.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced
}

function prefixText(body: string, label: string): string {
  const lead = `${label} `
  if (lead.length >= TEXT_MAX) return head(label, TEXT_MAX)
  const room = TEXT_MAX - lead.length
  return body.length <= room ? `${lead}${body}` : `${lead}${tail(body, room)}`
}

function labelBlock(label: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text: label, verbatim: true } }
}

function lastMrkdwn(blocks: readonly SlackBlock[]): number {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block?.type === 'section' && block.text?.type === 'mrkdwn') return i
  }
  return -1
}

function prefixExisting(blocks: readonly SlackBlock[], label: string): readonly SlackBlock[] {
  const index = lastMrkdwn(blocks)
  const block = blocks[index]
  if (index < 0 || block?.type !== 'section' || block.text?.type !== 'mrkdwn') return blocks
  const next = `${label} ${block.text.text}`
  if (next.length > SECTION_MAX) return blocks
  const text = { type: 'mrkdwn' as const, text: next, verbatim: block.text.verbatim }
  return blocks.map((item, i) => (i === index ? { ...block, text } : item))
}

function placeLabel(
  blocks: readonly SlackBlock[] | undefined,
  label: string,
): readonly SlackBlock[] | undefined {
  if (!blocks || blocks.length === 0 || label.length > SECTION_MAX) return blocks
  if (blocks.length < BLOCK_MAX) return [labelBlock(label), ...blocks]
  return prefixExisting(blocks, label)
}

/** Puts a safe label ahead of the already escaped body. An empty label leaves the message alone. */
function applyMention(message: SlackMessage, label: string): SlackMessage {
  if (label === '') return message
  const text = prefixText(message.text, label)
  const blocks = placeLabel(message.blocks, label)
  return blocks === undefined ? { text } : { text, blocks }
}

function mentionAudit(ref: SlackInstallationRef, label: MentionLabel): SlackAuditEvent {
  return {
    action: label.mentioned ? 'slack.user_mentioned' : 'slack.mention_unavailable',
    orgId: ref.orgId,
    installationId: ref.installationId,
    actorUserId: null,
    subjectUserId: label.subjectUserId,
    meta: label.mentioned
      ? { generation: ref.generation }
      : { generation: ref.generation, reason: 'identity_unavailable' },
  }
}

function sealText(text: string): string {
  return text.replaceAll('<!', '&lt;!').replaceAll('<@', '&lt;@')
}

function sealPiece(piece: SlackText): SlackText {
  const text = sealText(piece.text)
  return piece.type === 'mrkdwn' ? { ...piece, text, verbatim: true } : { ...piece, text }
}

function sealBlock(block: SlackBlock): SlackBlock {
  if (block.type === 'divider') return block
  if (block.type === 'header') {
    return { ...block, text: { ...block.text, text: sealText(block.text.text) } }
  }
  if (block.type === 'context') return { ...block, elements: block.elements.map(sealPiece) }
  const fields = block.fields?.map(sealPiece)
  if (block.text !== undefined && fields !== undefined) {
    return { ...block, text: sealPiece(block.text), fields }
  }
  if (block.text !== undefined) return { ...block, text: sealPiece(block.text) }
  if (fields !== undefined) return { ...block, fields }
  return block
}

/** Escapes caller broadcast and user tokens. The typed mention is added afterwards. */
export function sealCallerMessage(message: SlackMessage): SlackMessage {
  return {
    text: sealText(message.text),
    ...(message.blocks === undefined ? {} : { blocks: message.blocks.map(sealBlock) }),
  }
}

export async function prepareChannelMention(
  ctx: SlackContext,
  access: BotAccess,
  mention: SlackMention | undefined,
  message: SlackMessage,
): Promise<SlackOutcome<{ message: SlackMessage; audit: SlackAuditEvent | null }>> {
  if (!mention) return { status: 'ok', value: { message, audit: null } }
  const label = await mentionLabel(ctx, access, mention)
  if (label.status !== 'ok') return label
  return {
    status: 'ok',
    value: {
      message: applyMention(message, label.value.text),
      audit: mentionAudit(access.ref, label.value),
    },
  }
}
