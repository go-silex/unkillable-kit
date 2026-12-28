import * as z from 'zod'
import { type BotAccess, botCall, invalidResponse, openBot, settle } from './bot'
import { checkChannel, SLACK_CURSOR, sealCursor, slackCursor } from './channels'
import { CHANNEL_ID, HISTORY_SCOPES } from './config'
import { permanent } from './failures'
import { readMetadata } from './post'
import { installationAt, type SlackContext } from './store'
import type { Slack, SlackHistoryMessage, SlackOutcome } from './types'

type HistoryInput = Parameters<Slack['readChannelHistory']>[0]

/** Slack timestamps are `seconds.micros`, kept as strings so the fraction is not rounded. */
const TS = /^[0-9]{1,16}\.[0-9]{1,16}$/
const SUBTYPE = /^[a-z0-9_]{1,64}$/
const FILE_ID = /^F[A-Z0-9]{2,63}$/
const USER_ID = /^[A-Z0-9]{1,64}$/
const LONE_SURROGATE = /\p{Cs}/u
const TEXT_MAX = 40_000
const LIMIT_DEFAULT = 100
const LIMIT_MAX = 200
const REPLY_COUNT_MAX = 1_000_000
const FILE_MAX = 50

const providerMessage = z.looseObject({
  ts: z.string().regex(TS),
  thread_ts: z.string().regex(TS).optional(),
  subtype: z.string().max(64).optional(),
  user: z.string().max(64).optional(),
  text: z.string().max(TEXT_MAX).optional(),
  reply_count: z.number().int().nonnegative().max(REPLY_COUNT_MAX).optional(),
  files: z.array(z.unknown()).max(FILE_MAX).optional(),
  metadata: z.unknown().optional(),
})

const page = z.looseObject({
  messages: z.array(z.unknown()),
  has_more: z.boolean().optional(),
  response_metadata: z
    .object({ next_cursor: z.union([z.literal(''), z.string().regex(SLACK_CURSOR)]) })
    .optional(),
})

type Bounds = Readonly<{
  channel: string
  oldest: string
  latest: string
  limit: number
  cursor?: string
}>

/** Numeric compare of `seconds.micros` without converting the fraction through IEEE-754. */
function compareTs(left: string, right: string): number {
  const [leftSec, leftFrac] = left.split('.') as [string, string]
  const [rightSec, rightFrac] = right.split('.') as [string, string]
  const seconds = BigInt(leftSec) - BigInt(rightSec)
  if (seconds !== 0n) return seconds < 0n ? -1 : 1
  const width = Math.max(leftFrac.length, rightFrac.length)
  const a = leftFrac.padEnd(width, '0')
  const b = rightFrac.padEnd(width, '0')
  if (a === b) return 0
  return a < b ? -1 : 1
}

function inWindow(ts: string, bounds: Bounds): boolean {
  return compareTs(ts, bounds.oldest) >= 0 && compareTs(ts, bounds.latest) < 0
}

function fileIds(files: readonly unknown[] | undefined): readonly string[] {
  if (!files) return []
  const ids: string[] = []
  for (const file of files) {
    if (!file || typeof file !== 'object' || !('id' in file)) continue
    const { id } = file
    if (typeof id === 'string' && FILE_ID.test(id)) ids.push(id)
  }
  return ids
}

/** A fresh object: provider fields other than the contract never leave this function. */
function toMessage(raw: unknown): SlackHistoryMessage | null {
  const parsed = providerMessage.safeParse(raw)
  if (!parsed.success) return null
  const text = parsed.data.text ?? ''
  if (LONE_SURROGATE.test(text)) return null
  const subtype = parsed.data.subtype
  const user = parsed.data.user
  return {
    ts: parsed.data.ts,
    threadTs: parsed.data.thread_ts ?? null,
    subtype: subtype && SUBTYPE.test(subtype) ? subtype : null,
    userId: user && USER_ID.test(user) ? user : null,
    text,
    replyCount: parsed.data.reply_count ?? 0,
    fileIds: fileIds(parsed.data.files),
    metadata: readMetadata(parsed.data.metadata),
  }
}

function validate(input: HistoryInput): SlackOutcome<Bounds> {
  if (typeof input.slackChannelId !== 'string' || !CHANNEL_ID.test(input.slackChannelId))
    return permanent('destination_invalid')
  if (typeof input.oldest !== 'string' || !TS.test(input.oldest))
    return permanent('payload_invalid')
  if (typeof input.latest !== 'string' || !TS.test(input.latest))
    return permanent('payload_invalid')
  if (compareTs(input.oldest, input.latest) >= 0) return permanent('payload_invalid')
  const limit = input.limit ?? LIMIT_DEFAULT
  if (!(Number.isInteger(limit) && limit >= 1 && limit <= LIMIT_MAX))
    return permanent('payload_invalid')
  if (input.cursor !== undefined && typeof input.cursor !== 'string')
    return permanent('payload_invalid')
  return {
    status: 'ok',
    value: {
      channel: input.slackChannelId,
      oldest: input.oldest,
      latest: input.latest,
      limit,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    },
  }
}

function hasHistoryScopes(grantedScopesJson: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(grantedScopesJson)
  } catch {
    return false
  }
  if (!Array.isArray(parsed)) return false
  const scopes = new Set(parsed.filter((scope) => typeof scope === 'string'))
  return HISTORY_SCOPES.every((scope) => scopes.has(scope))
}

function providerForm(
  bounds: Bounds,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  return {
    channel: bounds.channel,
    oldest: bounds.oldest,
    latest: bounds.latest,
    // `inclusive` applies to both bounds; the window below drops `ts >= latest`.
    inclusive: 'true',
    include_all_metadata: 'true',
    limit: String(bounds.limit),
    ...extra,
  }
}

type ParsedPage = Readonly<{
  messages: readonly SlackHistoryMessage[]
  nextCursor: string
  hasMore: boolean
}>

function parsePage(
  body: Readonly<Record<string, unknown>>,
  bounds: Bounds,
  parentTs?: string,
): SlackOutcome<ParsedPage> {
  const parsed = page.safeParse(body)
  if (!parsed.success) return invalidResponse
  const messages: SlackHistoryMessage[] = []
  for (const raw of parsed.data.messages) {
    const message = toMessage(raw)
    if (!message) return invalidResponse
    if (!inWindow(message.ts, bounds)) continue
    if (parentTs !== undefined && compareTs(message.ts, parentTs) === 0) continue
    messages.push(message)
  }
  return {
    status: 'ok',
    value: {
      messages,
      nextCursor: parsed.data.response_metadata?.next_cursor ?? '',
      hasMore: parsed.data.has_more === true,
    },
  }
}
async function openHistory(
  ctx: SlackContext,
  input: HistoryInput,
): Promise<
  SlackOutcome<Readonly<{ access: BotAccess; bounds: Bounds; cursor: string | undefined }>>
> {
  const bounds = validate(input)
  if (bounds.status !== 'ok') return bounds
  if (ctx.options.history !== true) return permanent('missing_scope')
  const ref = {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  }
  const row = await installationAt(ctx.db, ref)
  if (row?.status !== 'active') return permanent('installation_unavailable')
  if (!hasHistoryScopes(row.grantedScopesJson)) return permanent('missing_scope')
  const cursor = await slackCursor(ctx, ref, bounds.value.cursor, 'history')
  if (cursor.status !== 'ok') return cursor
  const channel = await checkChannel(ctx, { ...ref, slackChannelId: bounds.value.channel })
  if (channel.status !== 'ok') return channel
  const access = await openBot(ctx, ref)
  if (access.status !== 'ok') return access
  return {
    status: 'ok',
    value: { access: access.value, bounds: bounds.value, cursor: cursor.value },
  }
}

function listOnce(
  history: readonly SlackHistoryMessage[],
  repliesByParent: ReadonlyMap<string, readonly SlackHistoryMessage[]>,
): readonly SlackHistoryMessage[] {
  const messages: SlackHistoryMessage[] = []
  const inReplies = (ts: string): boolean => {
    for (const page of repliesByParent.values()) {
      if (page.some((reply) => compareTs(reply.ts, ts) === 0)) return true
    }
    return false
  }
  for (const message of history) {
    const listed = messages.some((item) => compareTs(item.ts, message.ts) === 0)
    if (!inReplies(message.ts) && !listed) messages.push(message)
    for (const reply of repliesByParent.get(message.ts) ?? []) {
      if (!messages.some((item) => compareTs(item.ts, reply.ts) === 0)) messages.push(reply)
    }
  }
  return messages
}

async function appendThreads(
  ctx: SlackContext,
  access: BotAccess,
  bounds: Bounds,
  history: readonly SlackHistoryMessage[],
): Promise<SlackOutcome<readonly SlackHistoryMessage[]>> {
  const repliesByParent = new Map<string, readonly SlackHistoryMessage[]>()
  for (const message of history) {
    if (message.replyCount <= 0) continue
    const replies = settle(
      await botCall(ctx, access, 'conversations.replies', {
        form: providerForm(bounds, { ts: message.ts }),
      }),
    )
    if (replies.status !== 'ok') return replies
    const thread = parsePage(replies.value, bounds, message.ts)
    if (thread.status !== 'ok') return thread
    repliesByParent.set(message.ts, thread.value.messages)
  }
  return { status: 'ok', value: listOnce(history, repliesByParent) }
}

/**
 * One bounded page of a Slack channel the Organization's installation can already use.
 * The window is `[oldest, latest)`. Replies are one bounded page per thread on this page.
 * A ts returned by both this page's history and its replies is listed once, as the replies object.
 * A row whose parent is on another page stays here; this call does not read that page.
 */
export async function readChannelHistory(
  ctx: SlackContext,
  input: HistoryInput,
): Promise<
  SlackOutcome<Readonly<{ messages: readonly SlackHistoryMessage[]; nextCursor: string | null }>>
> {
  const opened = await openHistory(ctx, input)
  if (opened.status !== 'ok') return opened
  const { access, bounds, cursor } = opened.value
  const history = settle(
    await botCall(ctx, access, 'conversations.history', {
      form: providerForm(bounds, cursor === undefined ? {} : { cursor }),
    }),
  )
  if (history.status !== 'ok') return history
  const parents = parsePage(history.value, bounds)
  if (parents.status !== 'ok') return parents
  if (parents.value.hasMore && parents.value.nextCursor === '') return invalidResponse
  const messages = await appendThreads(ctx, access, bounds, parents.value.messages)
  if (messages.status !== 'ok') return messages
  const providerCursor = parents.value.nextCursor
  return {
    status: 'ok',
    value: {
      messages: messages.value,
      nextCursor:
        providerCursor === '' ? null : await sealCursor(ctx, input, providerCursor, 'history'),
    },
  }
}
