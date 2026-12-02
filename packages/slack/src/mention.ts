import { normalizeEmail } from '@kit/auth'
import * as z from 'zod'
import { botCall, invalidResponse, openBot, settle } from './bot'
import { CHANNEL_ID, SLACK_ID } from './config'
import { permanent } from './failures'
import { resolveMentionIdentity } from './identity'
import type { SlackContext } from './store'
import type {
  SlackAuditEvent,
  SlackMentionInput,
  SlackMessage,
  SlackOutcome,
  SlackReceipt,
} from './types'

const SECTION_MAX = 3_000
const FALLBACK_MAX = 4_000
const DM_ID = /^D[A-Z0-9]{2,63}$/
const receipt = z.object({
  channel: z.string().regex(/^[CGD][A-Z0-9]{2,63}$/),
  ts: z.string().regex(/^[0-9]{1,16}\.[0-9]{1,16}$/),
})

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

function escaped(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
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
  const once = decoded(value)
  if (!once) return out
  out.push(once.toLowerCase())
  const twice = decoded(once)
  if (twice) out.push(twice.toLowerCase())
  return out
}

/** Literal email, `@` percent-encoding, and one or two successful decodes. */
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
  if (/[<>|\s]/.test(serialized) || serialized.includes('\\')) return null
  return serialized
}

function safeLabel(label: string): string {
  return escaped(label.replaceAll('|', ' ').replaceAll('\n', ' ').replaceAll('\r', ' '))
}

function visibleName(name: string | null, email: string | null): string | null {
  if (!name || name.trim() === '') return null
  const trimmed = name.trim().replaceAll('|', ' ').replaceAll('\n', ' ').replaceAll('\r', ' ')
  if (trimmed.includes('@') || (email !== null && leaks(email, trimmed))) return null
  return escaped(trimmed)
}

function withinSection(escaped: string, tail: string | null): string | null {
  if (!tail)
    return escaped.length <= SECTION_MAX ? escaped : `${escaped.slice(0, SECTION_MAX - 1)}…`
  const room = SECTION_MAX - tail.length - 1
  if (room < 0) return null
  if (escaped.length === 0) return tail
  if (escaped.length <= room) return `${escaped} ${tail}`
  if (room < 1) return tail
  return `${escaped.slice(0, room - 1)}… ${tail}`
}

function render(
  input: SlackMentionInput,
  href: string,
  slackUserId: string | null,
): SlackMessage | null {
  const email = input.user.email
  const name = visibleName(input.user.name, email)
  const token = slackUserId && SLACK_ID.test(slackUserId) ? `<@${slackUserId}>` : null
  const body = withinSection(escaped(input.text), token ?? name)
  const label = safeLabel(input.link.label)
  const link = `<${href}|${label}>`
  if (body === null || link.length > SECTION_MAX) return null
  const fallback = (body.includes('<@') ? escaped(input.text) : body) || label
  const message: SlackMessage = {
    text: fallback.slice(0, FALLBACK_MAX),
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
    subjectUserId: input.user.id,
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

/**
 * Organization mention. The caller supplies an App user, never a Slack id or blocks.
 * OIDC wins; a rejection does not fall through to email. A 429 posts nothing.
 */
export async function mentionOnChannel(
  ctx: SlackContext,
  input: SlackMentionInput,
): Promise<SlackOutcome<SlackReceipt>> {
  if (!isAppUserId(input.user.id)) return permanent('payload_invalid')
  if (!CHANNEL_ID.test(input.channelId)) return permanent('payload_invalid')
  const href = serializedHref(input.link.href, input.allowedAppOrigins)
  if (!href) return permanent('payload_invalid')
  const email = input.user.email
  if (email && leaks(email, input.text, input.link.label, href)) return permanent('payload_invalid')
  const access = await openBot(ctx, input)
  if (access.status !== 'ok') return access
  const identity = await resolveMentionIdentity(ctx, access.value, input.user)
  if (identity.status !== 'ok') return identity
  const slackUserId = identity.value.kind === 'token' ? identity.value.slackUserId : null
  const message = render(input, href, slackUserId)
  if (!message) return permanent('payload_invalid')
  const sent = await postMention(ctx, access, input, message)
  if (sent.status !== 'ok') return sent
  await ctx.emit(audit(input, slackUserId !== null))
  return sent
}
