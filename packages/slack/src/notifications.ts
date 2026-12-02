import type { Channel, ChannelResult } from '@kit/notifications'
import { parseOrganizationMention, type SlackOrganizationMention } from './mention'
import type {
  Slack,
  SlackAddress,
  SlackAppUser,
  SlackBlock,
  SlackMessage,
  SlackOutcome,
  SlackText,
} from './types'

export type { SlackOrganizationMention }

const BUDGET_SECONDS = 86_400
const SECTION_MAX = 3_000
const FIELD_MAX = 2_000
const HEADER_MAX = 150
const FALLBACK_MAX = 4_000
const BLOCK_MAX = 50
const LIST_MAX = 10
const BLOCK_ID_MAX = 255

export type SlackNotificationContent = Readonly<{
  message: SlackMessage
  link: Readonly<{ href: string; label: string }>
}>
export type SlackNotificationDelivery = Readonly<{
  orgId: string
  deliveryId: string
  installationId: string
  generation: number
  target: SlackAddress
  message: SlackNotificationContent
}>

const permanent = (code: string): ChannelResult => ({ status: 'permanent', code })

/** Escapes `&`, `<` and `>` so caller text cannot become a Slack token. */
export function escapeSlackText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function allowedLink(href: string, origins: readonly string[]): boolean {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false
  if (!origins.includes(url.origin)) return false
  for (const key of url.searchParams.keys()) {
    if (/token|code|capability/i.test(key)) return false
  }
  return true
}

function allowedKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function rememberId(block: { block_id?: string }, seen: Set<string>): boolean {
  const id = block.block_id
  if (id === undefined) return true
  if (id.length < 1 || id.length > BLOCK_ID_MAX || seen.has(id)) return false
  if (/token|code|capability/i.test(id)) return false
  seen.add(id)
  return true
}

function copyId(block: { block_id?: string }): { block_id?: string } {
  return block.block_id === undefined ? {} : { block_id: block.block_id }
}

function plain(record: Record<string, unknown>, text: string): SlackText | null {
  if (record.emoji !== undefined && typeof record.emoji !== 'boolean') return null
  return record.emoji === undefined
    ? { type: 'plain_text', text }
    : { type: 'plain_text', text, emoji: record.emoji }
}

function mrkdwn(record: Record<string, unknown>, text: string): SlackText | null {
  if (record.verbatim !== undefined && typeof record.verbatim !== 'boolean') return null
  return record.verbatim === undefined
    ? { type: 'mrkdwn', text }
    : { type: 'mrkdwn', text, verbatim: record.verbatim }
}

function boundedText(value: unknown, max: number, plainOnly: boolean): SlackText | null {
  if (!value || typeof value !== 'object') return null
  const keys = plainOnly ? ['type', 'text', 'emoji'] : ['type', 'text', 'verbatim', 'emoji']
  if (!allowedKeys(value, keys)) return null
  const record = value as Record<string, unknown>
  if (typeof record.text !== 'string') return null
  const text = escapeSlackText(record.text)
  if (text.length < 1 || text.length > max) return null
  if (record.type === 'plain_text') return plain(record, text)
  return !plainOnly && record.type === 'mrkdwn' ? mrkdwn(record, text) : null
}

function textList(value: unknown, max: number, plainOnly: boolean): readonly SlackText[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > LIST_MAX) return null
  const parsed: SlackText[] = []
  for (const item of value) {
    const text = boundedText(item, max, plainOnly)
    if (!text) return null
    parsed.push(text)
  }
  return parsed
}

function section(block: Record<string, unknown>): SlackBlock | null {
  if (!allowedKeys(block, ['type', 'text', 'fields', 'block_id'])) return null
  const text = block.text === undefined ? undefined : boundedText(block.text, SECTION_MAX, false)
  if (block.text !== undefined && !text) return null
  const fields = block.fields === undefined ? undefined : textList(block.fields, FIELD_MAX, false)
  if (block.fields !== undefined && !fields) return null
  const id = copyId(block as { block_id?: string })
  if (text && fields) return { type: 'section', ...id, text, fields }
  if (text) return { type: 'section', ...id, text }
  if (fields) return { type: 'section', ...id, fields }
  return null
}

function oneBlock(block: SlackBlock, seen: Set<string>): SlackBlock | null {
  if (!block || typeof block !== 'object' || !rememberId(block, seen)) return null
  switch (block.type) {
    case 'divider':
      return allowedKeys(block, ['type', 'block_id']) ? { type: 'divider', ...copyId(block) } : null
    case 'header': {
      if (!allowedKeys(block, ['type', 'text', 'block_id'])) return null
      const text = boundedText(block.text, HEADER_MAX, true)
      return text?.type === 'plain_text' ? { type: 'header', text, ...copyId(block) } : null
    }
    case 'context': {
      if (!allowedKeys(block, ['type', 'elements', 'block_id'])) return null
      const elements = textList(block.elements, SECTION_MAX, false)
      return elements ? { type: 'context', elements, ...copyId(block) } : null
    }
    case 'section':
      return section(block)
    default:
      return null
  }
}

const ELLIPSIS = '…'

function cutFallback(text: string, room: number): string {
  let end = Math.min(text.length, room)
  const cut = end > 0 ? text.charCodeAt(end - 1) : 0
  if (cut >= 0xd800 && cut <= 0xdbff) end -= 1
  return text
    .slice(0, end)
    .replace(/<[^>]*$/, '')
    .replace(/&[a-z]*$/, '')
}

/** Keeps the deeplink whole. A link that cannot fit is refused, never cut. */
function withLink(message: SlackMessage, href: string, label: string): SlackMessage | null {
  const incoming = message.blocks ?? []
  if (incoming.length >= BLOCK_MAX) return null
  const seen = new Set<string>()
  const blocks: SlackBlock[] = []
  for (const block of incoming) {
    const parsed = oneBlock(block, seen)
    if (!parsed) return null
    blocks.push(parsed)
  }
  const token = `<${href}|${escapeSlackText(label)}>`
  if (token.length > SECTION_MAX) return null
  const separator = message.text.length === 0 ? '' : '\n'
  const escaped = escapeSlackText(message.text)
  const overhead = separator.length + token.length
  if (escaped.length + overhead <= FALLBACK_MAX) {
    return {
      text: `${escaped}${separator}${token}`,
      blocks: [
        ...blocks,
        { type: 'section', text: { type: 'mrkdwn', text: token, verbatim: true } },
      ],
    }
  }
  const room = FALLBACK_MAX - overhead - ELLIPSIS.length
  if (room < 0) return null
  return {
    text: `${cutFallback(escaped, room)}${ELLIPSIS}${separator}${token}`,
    blocks: [...blocks, { type: 'section', text: { type: 'mrkdwn', text: token, verbatim: true } }],
  }
}

function fromOutcome(outcome: SlackOutcome<unknown>): ChannelResult {
  if (outcome.status === 'ok') return { status: 'sent' }
  if (outcome.status === 'permanent') return permanent(outcome.code)
  const hint = outcome.retryAfterSeconds
  if (hint !== undefined && hint > BUDGET_SECONDS) return permanent('retry_after_exceeds_budget')
  return hint === undefined
    ? { status: 'retryable', code: outcome.code }
    : { status: 'retryable', code: outcome.code, retryAfterSeconds: hint }
}

type ChannelOptions = Readonly<{
  slack: Pick<Slack, 'postMessage'> & Partial<Pick<Slack, 'mentionOnChannel'>>
  allowedAppOrigins: readonly string[]
  readAppUser?: (input: Readonly<{ orgId: string; userId: string }>) => Promise<SlackAppUser | null>
}>

async function deliverMention(options: ChannelOptions, input: unknown): Promise<ChannelResult> {
  const parsed = parseOrganizationMention(input)
  const mention = options.slack.mentionOnChannel
  if (!(parsed && mention && options.readAppUser)) return permanent('payload_invalid')
  const user = await options.readAppUser({ orgId: parsed.orgId, userId: parsed.userId })
  if (!user || user.id !== parsed.userId) return permanent('identity_unavailable')
  return fromOutcome(
    await mention({
      orgId: parsed.orgId,
      installationId: parsed.installationId,
      generation: parsed.generation,
      channelId: parsed.channelId,
      userId: parsed.userId,
      readAppUser: options.readAppUser,
      text: parsed.text,
      link: parsed.link,
      allowedAppOrigins: options.allowedAppOrigins,
    }),
  )
}

/**
 * Maps one Slack post to the shared Channel result. It does not retry, sleep or clamp a hint
 * inside the budget. A hint past 86 400 s is the ADR-0020 budget code, with no send.
 * An Organization mention is a separate input; a post without one keeps the legacy wire.
 */
export function createSlackNotificationChannel(
  options: ChannelOptions,
): Channel<SlackNotificationDelivery | SlackOrganizationMention> {
  return {
    async send(input) {
      if ('kind' in input || 'userId' in input) return deliverMention(options, input)
      const { href, label } = input.message.link
      if (!allowedLink(href, options.allowedAppOrigins)) return permanent('payload_invalid')
      const message = withLink(input.message.message, href, label)
      if (!message) return permanent('payload_invalid')
      return fromOutcome(
        await options.slack.postMessage({
          orgId: input.orgId,
          installationId: input.installationId,
          generation: input.generation,
          address: input.target,
          message,
        }),
      )
    },
  }
}
