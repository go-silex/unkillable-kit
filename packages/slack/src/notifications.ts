import { normalizeEmail } from '@kit/auth'
import type { Channel, ChannelResult } from '@kit/notifications'
import type {
  Slack,
  SlackAddress,
  SlackBlock,
  SlackMessage,
  SlackOutcome,
  SlackText,
} from './types'

const BUDGET_SECONDS = 86_400
const SECTION_MAX = 3_000
const FIELD_MAX = 2_000
const HEADER_MAX = 150,
  FALLBACK_MAX = 4_000
const BLOCK_MAX = 50,
  LIST_MAX = 10,
  BLOCK_ID_MAX = 255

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

export function escapeSlackText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/@(here|channel|everyone)\b/gi, (_match, word: string) => `＠${word}`)
}

const BROADCAST = /@(here|channel|everyone)\b/gi
const OPENER = /<!(?:channel|here|everyone|subteam\^)|<@[UW]/g
const SPAN = /<!date\^[^>\n]*>|<https?:\/\/[^>\n]*>|https?:\/\/[^\s<>]+/g

function sealMentions(text: string): string {
  return text
    .replace(OPENER, (token) => `&lt;${token.slice(1)}`)
    .replace(BROADCAST, (_match, word: string) => `＠${word}`)
}

function httpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

function keptLink(token: string): string | null {
  const bar = token.indexOf('|')
  const href = token.slice(1, bar < 0 ? -1 : bar)
  if (href.includes('<') || href.includes('>') || !httpUrl(href)) return null
  if (bar < 0) return token
  return `<${href}|${sealSlackText(token.slice(bar + 1, -1))}>`
}

function keepSpan(token: string): string {
  if (token.startsWith('<!date')) return token
  if (token.startsWith('http')) return httpUrl(token) ? token : sealMentions(token)
  return keptLink(token) ?? sealMentions(token)
}

export function sealSlackText(text: string): string {
  const parts: string[] = []
  let last = 0
  for (const match of text.matchAll(SPAN)) {
    const start = match.index ?? 0
    parts.push(sealMentions(text.slice(last, start)))
    parts.push(keepSpan(match[0]))
    last = start + match[0].length
  }
  parts.push(sealMentions(text.slice(last)))
  return parts.join('')
}

function unfold(value: string): string {
  const decoded = value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
  const entity: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' }
  return decoded.replace(/&amp;|&lt;|&gt;/g, (hit) => entity[hit] ?? hit).toLowerCase()
}

export function payloadLeaksEmail(email: string | null, value: unknown): boolean {
  const raw = (email ?? '').trim().toLowerCase()
  if (raw === '') return false
  const json = JSON.stringify(value)
  const folded = unfold(json)
  return (
    json.toLowerCase().includes(raw) ||
    folded.includes(normalizeEmail(raw)) ||
    folded.includes(unfold(raw))
  )
}

function allowedLink(href: string, origins: readonly string[]): boolean {
  const url = httpUrl(href) ? new URL(href) : null
  if (url?.protocol !== 'https:' || url.username || url.password) return false
  if (!origins.includes(url.origin)) return false
  for (const key of url.searchParams.keys()) {
    if (/token|code|capability|secret/i.test(key)) return false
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
function linkHref(href: string): string {
  return new URL(href).href.replaceAll('|', '%7C')
}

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
  const token = `<${linkHref(href)}|${escapeSlackText(label)}>`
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

/**
 * Maps one Slack post to the shared Channel result. It does not retry, sleep or clamp a hint
 * inside the budget. A hint past 86 400 s is the ADR-0020 budget code, with no send.
 */
export function createSlackNotificationChannel(
  options: Readonly<{
    slack: Pick<Slack, 'postMessage'>
    allowedAppOrigins: readonly string[]
  }>,
): Channel<SlackNotificationDelivery> {
  return {
    async send(input) {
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
