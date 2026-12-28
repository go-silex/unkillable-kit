import { normalizeEmail } from '@kit/auth'
import * as z from 'zod'
import { botCall, invalidResponse, openBot, settle } from './bot'
import { proveMentionChannel } from './channels'
import { CHANNEL_ID, SLACK_ID } from './config'
import { permanent } from './failures'
import { resolveMentionIdentity } from './identity'
import { receipt } from './post'
import type { SlackContext } from './store'
import type {
  SlackAppUser,
  SlackAuditEvent,
  SlackMentionInput,
  SlackMessage,
  SlackOutcome,
  SlackReceipt,
} from './types'

const SECTION_MAX = 3_000
const FALLBACK_MAX = 4_000
const DM_ID = /^D[A-Z0-9]{2,63}$/
const USER_ID = /^[UW][A-Z0-9]{2,63}$/

/** An App user id. A Slack user, channel or DM id is not an address. */
function isAppUserId(id: string): boolean {
  if (id.length < 1 || id.length > 256) return false
  for (const char of id) if (char.charCodeAt(0) < 32 || '@<>| '.includes(char)) return false
  if (SLACK_ID.test(id) || CHANNEL_ID.test(id) || DM_ID.test(id)) return false
  return true
}

export type SlackOrganizationMention = Readonly<{
  kind: 'organization-mention'
  orgId: string
  deliveryId: string
  installationId: string
  generation: number
  channelId: string
  userId: string
  text: string
  link: Readonly<{ href: string; label: string }>
}>

const organizationMention = z.strictObject({
  kind: z.literal('organization-mention'),
  orgId: z.string().min(1).max(256),
  deliveryId: z.string().min(1).max(256),
  installationId: z.string().min(1).max(256),
  generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  channelId: z.string().regex(CHANNEL_ID),
  userId: z.string().refine(isAppUserId),
  text: z.string().max(FALLBACK_MAX),
  link: z.strictObject({
    href: z.string().min(1).max(2048),
    label: z.string().min(1).max(300),
  }),
})

/** Extra fields, a Slack id or a DM target never reach the reader or Slack. */
export function parseOrganizationMention(input: unknown): SlackOrganizationMention | null {
  const parsed = organizationMention.safeParse(input)
  return parsed.success ? parsed.data : null
}

/** Escapes `&`, `<` and `>` so caller text cannot become a Slack token. */
export function escapeSlackText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Cuts escaped text to `max` UTF-16 units. Mentions and links are appended after the cut. */
export function clipSlackText(text: string, max: number): string {
  if (text.length <= max) return text
  let end = Math.max(0, max)
  const cut = end > 0 ? text.charCodeAt(end - 1) : 0
  if (cut >= 0xd800 && cut <= 0xdbff) end -= 1
  return text.slice(0, end).replace(/&[a-z]*$/, '')
}

function decoded(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

function expansions(value: string): string[] {
  const out = [value.toLowerCase()]
  let current = value
  for (let i = 0; i < value.length; i += 1) {
    const next = current.replace(/%(?:[0-9a-fA-F]{2})+/g, (run) => decoded(run) ?? run)
    if (next === current) break
    out.push(next.toLowerCase())
    current = next
  }
  return out
}

function leaks(email: string, ...parts: string[]): boolean {
  const needle = normalizeEmail(email)
  if (!needle.includes('@')) return false
  const forms = [needle, needle.replaceAll('@', '%40'), encodeURIComponent(needle)]
  const haystack = parts.flatMap(expansions).join('\n')
  return forms.some((form) => haystack.includes(form))
}

function serializedHref(href: string, origins: readonly string[]): string | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null
  if (!origins.includes(url.origin)) return null
  for (const key of url.searchParams.keys()) {
    if (/token|code|capability|secret/i.test(key)) return null
  }
  const serialized = url.toString()
  const parts = [serialized, url.pathname, url.search, url.hash, ...url.searchParams.values()]
  if (/[<>|\s]/.test(serialized) || serialized.includes('\\')) return null
  if (parts.some((part) => part.includes('%') && decoded(part) === null)) return null
  return serialized
}

function safeLabel(label: string): string {
  return escapeSlackText(label.replaceAll('|', ' ').replaceAll('\n', ' ').replaceAll('\r', ' '))
}

const BROADCAST = /(?:^|\s)@(?:channel|here|everyone)(?![A-Za-z0-9_])/i

function visibleName(name: string | null, email: string | null): string | null {
  if (!name || name.trim() === '') return null
  const trimmed = name.trim().replaceAll('|', ' ').replaceAll('\n', ' ').replaceAll('\r', ' ')
  if (BROADCAST.test(trimmed) || (email !== null && leaks(email, trimmed))) return null
  return escapeSlackText(trimmed)
}

function withinSection(text: string, tail: string | null): string | null {
  if (!tail) return text.length <= SECTION_MAX ? text : `${clipSlackText(text, SECTION_MAX - 1)}…`
  const room = SECTION_MAX - tail.length - 1
  if (room < 0) return null
  if (text.length === 0) return tail
  if (text.length <= room) return `${text} ${tail}`
  if (room < 1) return tail
  return `${clipSlackText(text, room - 1)}… ${tail}`
}

function render(
  user: SlackAppUser,
  input: SlackMentionInput,
  href: string,
  slackUserId: string | null,
): SlackMessage | null {
  const email = user.email
  const name = visibleName(user.name, email)
  const token = slackUserId && USER_ID.test(slackUserId) ? `<@${slackUserId}>` : null
  const body = withinSection(escapeSlackText(input.text), token ?? name)
  const label = safeLabel(input.link.label)
  const link = `<${href}|${label}>`
  if (body === null || link.length > SECTION_MAX) return null
  const fallback = (body.includes('<@') ? escapeSlackText(input.text) : body) || label
  const message: SlackMessage = {
    text: clipSlackText(fallback, FALLBACK_MAX),
    blocks: [
      ...(body.length > 0
        ? [
            {
              type: 'section' as const,
              text: { type: 'mrkdwn' as const, text: body, verbatim: true },
            },
          ]
        : []),
      { type: 'section', text: { type: 'mrkdwn', text: link, verbatim: true } },
    ],
  }
  if (email && leaks(email, JSON.stringify(message), href, label)) return null
  return message
}

function audit(input: SlackMentionInput, mentioned: boolean): SlackAuditEvent {
  return {
    action: mentioned ? 'slack.user_mentioned' : 'slack.mention_unavailable',
    orgId: input.orgId,
    installationId: input.installationId,
    actorUserId: null,
    subjectUserId: input.userId,
    meta: { generation: input.generation },
  }
}

async function postMention(
  ctx: SlackContext,
  access: Awaited<ReturnType<typeof openBot>> & { status: 'ok' },
  input: SlackMentionInput,
  message: SlackMessage,
): Promise<SlackOutcome<SlackReceipt>> {
  const response = await botCall(ctx, access.value, 'chat.postMessage', {
    json: {
      channel: input.channelId,
      text: message.text,
      blocks: message.blocks,
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
    },
  })
  const result = settle(response)
  if (result.status !== 'ok') return result
  const body = receipt.safeParse(result.value)
  if (!body.success) return invalidResponse
  return { status: 'ok', value: { channelId: body.data.channel, ts: body.data.ts } }
}

async function readMentionUser(
  input: SlackMentionInput,
  href: string,
): Promise<SlackOutcome<SlackAppUser>> {
  const user = await input.readAppUser({ orgId: input.orgId, userId: input.userId })
  if (!user) return permanent('identity_unavailable')
  const member = {
    id: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    name: user.name,
  }
  if (member.id !== input.userId || !isAppUserId(member.id))
    return permanent('identity_unavailable')
  if (
    member.email &&
    (leaks(member.email, input.text, input.link.label) || linkCarriesEmail(member.email, href))
  )
    return permanent('payload_invalid')
  return { status: 'ok', value: member }
}

function linkCarriesEmail(email: string, href: string): boolean {
  const url = new URL(href)
  return leaks(email, href, url.pathname, url.hash, ...url.searchParams.values())
}

const MENTION_KEYS = new Set('allowedAppOrigins channelId generation installationId'.split(' '))
for (const key of 'link orgId readAppUser text userId'.split(' ')) MENTION_KEYS.add(key)

function exactMention(input: object): boolean {
  const keys = Object.keys(input)
  if (keys.length !== MENTION_KEYS.size || keys.some((key) => !MENTION_KEYS.has(key))) return false
  const link = (input as { link?: unknown }).link
  if (link === null || typeof link !== 'object') return false
  const linkKeys = Object.keys(link)
  return linkKeys.length === 2 && linkKeys.includes('href') && linkKeys.includes('label')
}

function frozen(input: SlackMentionInput): SlackMentionInput {
  return {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
    channelId: input.channelId,
    userId: input.userId,
    text: input.text,
    link: { href: input.link.href, label: input.link.label },
    allowedAppOrigins: [...input.allowedAppOrigins],
    readAppUser: input.readAppUser,
  }
}

export async function mentionOnChannel(
  ctx: SlackContext,
  input: SlackMentionInput,
): Promise<SlackOutcome<SlackReceipt>> {
  if (input === null || typeof input !== 'object' || !exactMention(input))
    return permanent('payload_invalid')
  const request = frozen(input)
  if (!(isAppUserId(request.userId) && CHANNEL_ID.test(request.channelId)))
    return permanent('payload_invalid')
  const href = serializedHref(request.link.href, request.allowedAppOrigins)
  if (!href) return permanent('payload_invalid')
  const user = await readMentionUser(request, href)
  if (user.status !== 'ok') return user
  const destination = await proveMentionChannel(ctx, request)
  if (destination.status !== 'ok') return destination
  const access = await openBot(ctx, request)
  if (access.status !== 'ok') return access
  const identity = await resolveMentionIdentity(ctx, access.value, user.value)
  if (identity.status !== 'ok') return identity
  const slackUserId = identity.value.kind === 'token' ? identity.value.slackUserId : null
  if (slackUserId !== null && !USER_ID.test(slackUserId)) return invalidResponse
  const message = render(user.value, request, href, slackUserId)
  if (!message) return permanent('payload_invalid')
  const sent = await postMention(ctx, access, request, message)
  if (sent.status !== 'ok') return sent
  await ctx.emit(audit(request, slackUserId !== null))
  return sent
}
