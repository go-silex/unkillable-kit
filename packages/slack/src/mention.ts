import { normalizeEmail } from '@kit/auth'
import * as z from 'zod'
import { type BotAccess, botCall, invalidResponse, settle } from './bot'
import { SLACK_ID } from './config'
import { permanent } from './failures'
import { dropEmailHint, linkedSlackUser, resolveIdentity } from './identity'
import { payloadLeaksEmail, sealSlackText } from './notifications'
import type { SlackContext } from './store'
import type {
  SlackAuditEvent,
  SlackBlock,
  SlackInstallationRef,
  SlackMention,
  SlackMessage,
  SlackOutcome,
  SlackSection,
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
    profile: z.object({ email: z.string().nullable().optional() }).optional(),
  }),
})

function escapeName(name: string): string {
  return sealSlackText(
    name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  )
}

const EMAIL_SHAPE = /[^\s@]+@[^\s@]+\.[^\s@]+/

function displayName(mention: SlackMention): string {
  const name = mention.name?.trim() ?? ''
  const email = mention.user.email?.trim() ?? ''
  const repeatsEmail = email !== '' && name.toLowerCase().includes(email.toLowerCase())
  if (name === '' || repeatsEmail || EMAIL_SHAPE.test(name)) return ''
  return escapeName(name)
}

function fallback(mention: SlackMention): SlackOutcome<MentionLabel> {
  return {
    status: 'ok',
    value: { subjectUserId: mention.user.id, mentioned: false, text: displayName(mention) },
  }
}

function rejected(failure: { status: string; code?: string }): boolean {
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
  profile: Readonly<{ email?: string | null }> | undefined,
  email: string | null,
): boolean {
  if (email === null) return true
  const current = profile?.email
  if (current == null || current === '') return false
  return normalizeEmail(current) === email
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

async function mentionLabel(
  ctx: SlackContext,
  access: BotAccess,
  mention: SlackMention,
): Promise<SlackOutcome<MentionLabel>> {
  const identity = await resolveIdentity(ctx, access, mention.user, 'absent')
  if (identity.status !== 'ok') return rejected(identity) ? fallback(mention) : identity
  if (identity.value.kind !== 'linked') return fallback(mention)
  const email = identity.value.source === 'email' ? normalizeEmail(mention.user.email ?? '') : null
  const confirmed = await confirmMention(ctx, access, identity.value.slackUserId, email)
  if (confirmed.status !== 'ok') return confirmed
  if (!confirmed.value) {
    if (identity.value.source === 'email') await dropEmailHint(ctx, access, mention.user.id)
    return fallback(mention)
  }
  const bound = await linkedSlackUser(ctx, access, mention.user.id)
  const same = bound === identity.value.slackUserId
  if (identity.value.source === 'oidc' ? !same : bound !== undefined && !same)
    return fallback(mention)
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

function prefixText(body: string, label: string): { text: string; fitted: boolean } {
  const lead = `${label} `
  if (lead.length >= TEXT_MAX) return { text: head(label, TEXT_MAX), fitted: false }
  const room = TEXT_MAX - lead.length
  if (body.length <= room) return { text: `${lead}${body}`, fitted: true }
  const token = body.match(/<https:\/\/[^>\n]*>$/)?.[0] ?? ''
  if (token.length > room) return { text: body, fitted: false }
  const rest = body.slice(0, body.length - token.length)
  return { text: `${lead}${tail(rest, room - token.length)}${token}`, fitted: true }
}

function callerBody(text: string): string {
  const cut = text.lastIndexOf('\n<https://')
  return cut >= 0 ? text.slice(0, cut) : text.startsWith('<https://') ? '' : text
}

function shown(label: string, body: string): string {
  if (body === '') return label
  const next = `${label} ${body}`
  if (next.length <= SECTION_MAX) return next
  const room = SECTION_MAX - label.length - 1
  return room < 1 ? label : `${label} ${head(body, room)}`
}
function labelBlock(text: string): SlackBlock {
  return { type: 'section', text: { type: 'mrkdwn', text, verbatim: true } }
}

function prefixExisting(blocks: readonly SlackBlock[], label: string): readonly SlackBlock[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]
    if (block?.type !== 'section' || block.text?.type !== 'mrkdwn') continue
    const next = `${label} ${block.text.text}`
    if (next.length > SECTION_MAX) continue
    const text = { type: 'mrkdwn' as const, text: next, verbatim: block.text.verbatim }
    return blocks.map((item, at) => (at === i ? { ...block, text } : item))
  }
  return blocks
}

function placeLabel(
  blocks: readonly SlackBlock[] | undefined,
  label: string,
  body: string,
): { blocks: readonly SlackBlock[] | undefined; placed: boolean } {
  if (!blocks || blocks.length === 0) return { blocks: undefined, placed: false }
  const text = shown(label, body)
  if (blocks.length < BLOCK_MAX) return { blocks: [labelBlock(text), ...blocks], placed: true }
  const prefixed = prefixExisting(blocks, label)
  return { blocks: prefixed, placed: prefixed !== blocks }
}

function applyMention(
  message: SlackMessage,
  label: string,
): { message: SlackMessage; visible: boolean; inserted: boolean } {
  if (label === '') return { message, visible: false, inserted: false }
  const prefixed = prefixText(message.text, label)
  const placed = placeLabel(message.blocks, label, callerBody(message.text))
  const inserted = placed.placed || prefixed.fitted
  if (!inserted) return { message, visible: false, inserted: false }
  const text = prefixed.fitted ? prefixed.text : message.text
  const next = placed.blocks === undefined ? { text } : { text, blocks: placed.blocks }
  const visible = placed.placed || (!message.blocks?.length && prefixed.fitted)
  return { message: next, visible, inserted }
}

function mentionAudit(ref: SlackInstallationRef, label: MentionLabel): SlackAuditEvent {
  const subjectUserId = label.subjectUserId.includes('@') ? undefined : label.subjectUserId
  return {
    action: label.mentioned ? 'slack.user_mentioned' : 'slack.mention_unavailable',
    orgId: ref.orgId,
    installationId: ref.installationId,
    actorUserId: null,
    ...(subjectUserId === undefined ? {} : { subjectUserId }),
    meta: label.mentioned
      ? { generation: ref.generation }
      : { generation: ref.generation, reason: 'identity_unavailable' },
  }
}

function sealPiece(piece: SlackText): SlackText {
  if (piece.type !== 'mrkdwn') return piece
  return { ...piece, text: sealSlackText(piece.text) }
}

function unsafeId(id: string | undefined): boolean {
  return id !== undefined && (id.includes('<!') || id.includes('<@'))
}

function sealSection(block: SlackSection): SlackBlock | null {
  const text = block.text === undefined ? undefined : sealPiece(block.text)
  const fields = block.fields?.map(sealPiece)
  const fieldsTooLong = fields?.some((item) => item.text.length > 2_000) === true
  if ((text && text.text.length > SECTION_MAX) || fieldsTooLong) return null
  if (text !== undefined && fields !== undefined) return { ...block, text, fields }
  if (text !== undefined) return { ...block, text }
  if (fields !== undefined) return { ...block, fields }
  return block
}

function sealBlock(block: SlackBlock): SlackBlock | null {
  if (unsafeId(block.block_id)) return null
  if (block.type === 'divider') return block
  if (block.type === 'header') return block
  if (block.type === 'context') {
    const elements = block.elements.map(sealPiece)
    return elements.some((item) => item.text.length > SECTION_MAX) ? null : { ...block, elements }
  }
  return sealSection(block)
}

export function sealCallerMessage(message: SlackMessage): SlackMessage | null {
  const text = sealSlackText(message.text)
  if (text.length > TEXT_MAX) return null
  if (!message.blocks) return { text }
  const blocks: SlackBlock[] = []
  for (const block of message.blocks) {
    const sealed = sealBlock(block)
    if (!sealed) return null
    blocks.push(sealed)
  }
  return { text, blocks }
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
  const tokenRendered = applyMention(message, label.value.text)
  if (label.value.mentioned && !tokenRendered.visible) return permanent('payload_invalid')
  const claimed = label.value.mentioned
  const name = displayName(mention)
  const rendered = claimed ? tokenRendered : applyMention(message, name)
  if (!claimed && name !== '' && !rendered.inserted) return permanent('payload_invalid')
  const audit = mentionAudit(access.ref, {
    ...label.value,
    mentioned: claimed,
    text: claimed ? label.value.text : rendered.inserted ? name : '',
  })
  const value = { message: rendered.inserted ? rendered.message : message, audit }
  if (!payloadLeaksEmail(mention.user.email, value)) return { status: 'ok', value }
  const bareAudit = { ...label.value, mentioned: false, text: '' }
  const bare = { message, audit: mentionAudit(access.ref, bareAudit) }
  if (payloadLeaksEmail(mention.user.email, bare)) return permanent('payload_invalid')
  return { status: 'ok', value: bare }
}
