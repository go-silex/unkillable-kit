import { normalizeEmail } from '@kit/auth'
import { and, eq, sql } from 'drizzle-orm'
import * as z from 'zod'
import { type BotAccess, botCall, invalidResponse, settle } from './bot'
import { EMAIL_HINT_TTL_MS, SLACK_ID } from './config'
import { slackEmailMatches, slackInstallations, slackUserLinks } from './drizzle-schema'
import { sha256Hex } from './encoding'
import { permanent } from './failures'
import type { SlackContext } from './store'
import type { SlackOutcome, SlackUser, SlackUserMatch } from './types'

/** The App User as received: server-side IDs only; the email is a claim of the App. */
export const userInput = z.strictObject({
  id: z.string().min(1).max(256),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
})

const slackUser = z.object({
  user: z.object({
    id: z.string().regex(SLACK_ID),
    team_id: z.string(),
    deleted: z.boolean(),
    is_bot: z.boolean(),
    is_app_user: z.boolean(),
    profile: z.object({ email: z.string().optional() }),
  }),
})
type SlackUserBody = z.infer<typeof slackUser>['user']

type Subject = Readonly<{ userId: string; email: string; fingerprint: string }>

/** `valid` only for an active human of this workspace whose current email is the App's. */
function judge(user: SlackUserBody, teamId: string, email: string) {
  if (user.deleted) return 'inactive'
  if (user.team_id !== teamId || user.is_bot || user.is_app_user) return 'mismatch'
  const current = user.profile.email
  return current !== undefined && normalizeEmail(current) === email ? 'valid' : 'mismatch'
}

function owned(
  table: typeof slackUserLinks | typeof slackEmailMatches,
  a: BotAccess,
  userId: string,
) {
  return and(
    eq(table.installationId, a.ref.installationId),
    eq(table.orgId, a.ref.orgId),
    eq(table.userId, userId),
  )
}

/** Drops this generation's hint only: an older attempt never removes a newer generation's hint. */
export async function dropEmailHint(ctx: SlackContext, access: BotAccess, userId: string) {
  await ctx.db
    .delete(slackEmailMatches)
    .where(
      and(
        owned(slackEmailMatches, access, userId),
        eq(slackEmailMatches.generation, access.ref.generation),
      ),
    )
}

/** Positive hint only, fenced on the active installation at this generation. */
async function storeHint(ctx: SlackContext, a: BotAccess, s: Subject, slackUserId: string) {
  const now = ctx.options.now()
  const i = slackInstallations
  await ctx.db.run(sql`INSERT INTO slack_email_matches
    (installation_id, org_id, user_id, generation, email_fingerprint, slack_user_id, resolved_at)
    SELECT ${a.ref.installationId}, ${a.ref.orgId}, ${s.userId}, ${a.ref.generation},
      ${s.fingerprint}, ${slackUserId}, ${now}
    WHERE EXISTS (SELECT 1 FROM ${i} WHERE ${i.id} = ${a.ref.installationId}
      AND ${i.orgId} = ${a.ref.orgId} AND ${i.generation} = ${a.ref.generation}
      AND ${i.status} = 'active')
    ON CONFLICT (installation_id, org_id, user_id) DO UPDATE SET
      generation = excluded.generation, email_fingerprint = excluded.email_fingerprint,
      slack_user_id = excluded.slack_user_id, resolved_at = excluded.resolved_at`)
}

/** Revalidation answers that mean "no current identity behind this ID", not an outage. */
const GONE = new Set(['user_not_found', 'user_not_visible'])

async function confirmHint(
  ctx: SlackContext,
  access: BotAccess,
  subject: Subject,
  slackUserId: string,
  strict = false,
): Promise<SlackOutcome<boolean>> {
  const response = await botCall(ctx, access, 'users.info', { form: { user: slackUserId } })
  if (response.kind === 'error' && GONE.has(response.error)) return { status: 'ok', value: false }
  const result = settle(response)
  if (result.status !== 'ok') return result
  const body = slackUser.safeParse(result.value)
  if (!body.success) return invalidResponse
  if (strict && !/^[UW][A-Z0-9]{2,63}$/.test(body.data.user.id)) return invalidResponse
  const same =
    body.data.user.id === slackUserId &&
    judge(body.data.user, access.row.teamId, subject.email) === 'valid'
  return { status: 'ok', value: same }
}

/** A fresh hint is revalidated. `stopOnReject` returns absence instead of a second lookup. */
async function revalidateHint(
  ctx: SlackContext,
  access: BotAccess,
  subject: Subject,
  stopOnReject = false,
  strict = false,
): Promise<SlackOutcome<string> | 'absent' | null> {
  const [hint] = await ctx.db
    .select()
    .from(slackEmailMatches)
    .where(owned(slackEmailMatches, access, subject.userId))
    .limit(1)
  if (!hint) return null
  const age = ctx.options.now() - hint.resolvedAt
  const fresh =
    hint.generation === access.ref.generation &&
    hint.emailFingerprint === subject.fingerprint &&
    age >= 0 &&
    age < EMAIL_HINT_TTL_MS
  if (fresh) {
    const confirmed = await confirmHint(ctx, access, subject, hint.slackUserId, strict)
    if (confirmed.status !== 'ok') return confirmed
    if (confirmed.value) return { status: 'ok', value: hint.slackUserId }
    if (stopOnReject) {
      await dropEmailHint(ctx, access, subject.userId)
      return 'absent'
    }
  }
  await dropEmailHint(ctx, access, subject.userId)
  return null
}

/** At most one fresh `users.lookupByEmail`; `users_not_found` is an answer, not an outage. */
async function lookup(
  ctx: SlackContext,
  access: BotAccess,
  subject: Subject,
): Promise<SlackOutcome<SlackUserMatch>> {
  const response = await botCall(ctx, access, 'users.lookupByEmail', {
    form: { email: subject.email },
  })
  if (response.kind === 'error' && response.error === 'users_not_found')
    return { status: 'ok', value: { kind: 'unmapped', reason: 'user_not_found' } }
  const result = settle(response)
  if (result.status !== 'ok') return result
  const body = slackUser.safeParse(result.value)
  if (!body.success) return invalidResponse
  const verdict = judge(body.data.user, access.row.teamId, subject.email)
  if (verdict !== 'valid')
    return {
      status: 'ok',
      value: {
        kind: 'unmapped',
        reason: verdict === 'inactive' ? 'slack_user_inactive' : 'user_not_found',
      },
    }
  await storeHint(ctx, access, subject, body.data.user.id)
  return {
    status: 'ok',
    value: { kind: 'linked', slackUserId: body.data.user.id, source: 'email' },
  }
}

/**
 * The current identity of an App User: an explicit OIDC link first, with no
 * `users.info` and no email fallback. A verified email is revalidated before use.
 */
export async function resolveIdentity(
  ctx: SlackContext,
  access: BotAccess,
  user: SlackUser,
): Promise<SlackOutcome<SlackUserMatch>> {
  const [link] = await ctx.db
    .select({ slackUserId: slackUserLinks.slackUserId })
    .from(slackUserLinks)
    .where(owned(slackUserLinks, access, user.id))
    .limit(1)
  if (link)
    return {
      status: 'ok',
      value: { kind: 'linked', slackUserId: link.slackUserId, source: 'oidc' },
    }
  if ((user.email?.length ?? 0) > 320) return permanent('destination_invalid')
  const raw = user.email?.trim() ?? ''
  if (raw === '' || user.emailVerified !== true) {
    // A missing or unverified App email invalidates any hint; no negative cache is kept.
    await dropEmailHint(ctx, access, user.id)
    const reason = raw === '' ? 'email_absent' : 'email_unverified'
    return { status: 'ok', value: { kind: 'unmapped', reason } }
  }
  const email = normalizeEmail(raw)
  const subject: Subject = {
    userId: user.id,
    email,
    fingerprint: await sha256Hex(
      ctx.options.crypto,
      JSON.stringify([access.ref.orgId, access.ref.installationId, user.id, email]),
    ),
  }
  const hinted = await revalidateHint(ctx, access, subject)
  if (hinted === 'absent' || hinted === null) return lookup(ctx, access, subject)
  if (hinted.status !== 'ok') return hinted
  return { status: 'ok', value: { kind: 'linked', slackUserId: hinted.value, source: 'email' } }
}

function activeHuman(user: SlackUserBody, teamId: string, slackUserId: string) {
  return (
    user.id === slackUserId &&
    user.team_id === teamId &&
    !user.deleted &&
    !user.is_bot &&
    !user.is_app_user
  )
}

async function confirmActive(
  ctx: SlackContext,
  access: BotAccess,
  slackUserId: string,
): Promise<SlackOutcome<boolean>> {
  const response = await botCall(ctx, access, 'users.info', { form: { user: slackUserId } })
  if (response.kind === 'error' && GONE.has(response.error)) return { status: 'ok', value: false }
  const result = settle(response)
  if (result.status !== 'ok') return result
  const body = slackUser.safeParse(result.value)
  if (!(body.success && /^[UW][A-Z0-9]{2,63}$/.test(body.data.user.id))) return invalidResponse
  return { status: 'ok', value: activeHuman(body.data.user, access.row.teamId, slackUserId) }
}

export type MentionIdentity = Readonly<{ kind: 'token'; slackUserId: string } | { kind: 'absent' }>

async function emailMention(
  ctx: SlackContext,
  access: BotAccess,
  user: SlackUser,
): Promise<SlackOutcome<MentionIdentity>> {
  if ((user.email?.length ?? 0) > 320) return permanent('destination_invalid')
  const raw = user.email?.trim() ?? ''
  if (raw === '' || user.emailVerified !== true) {
    await dropEmailHint(ctx, access, user.id)
    return { status: 'ok', value: { kind: 'absent' } }
  }
  const email = normalizeEmail(raw)
  const subject: Subject = {
    userId: user.id,
    email,
    fingerprint: await sha256Hex(
      ctx.options.crypto,
      JSON.stringify([access.ref.orgId, access.ref.installationId, user.id, email]),
    ),
  }
  const hinted = await revalidateHint(ctx, access, subject, true, true)
  if (hinted === 'absent') return { status: 'ok', value: { kind: 'absent' } }
  if (hinted?.status === 'ok')
    return { status: 'ok', value: { kind: 'token', slackUserId: hinted.value } }
  if (hinted) return hinted
  return confirmedLookup(ctx, access, subject)
}

async function confirmedLookup(
  ctx: SlackContext,
  access: BotAccess,
  subject: Subject,
): Promise<SlackOutcome<MentionIdentity>> {
  const found = await lookup(ctx, access, subject)
  if (found.status !== 'ok') return found
  if (found.value.kind !== 'linked') return { status: 'ok', value: { kind: 'absent' } }
  const confirmed = await confirmHint(ctx, access, subject, found.value.slackUserId, true)
  if (confirmed.status !== 'ok') return confirmed
  if (!confirmed.value) {
    await dropEmailHint(ctx, access, subject.userId)
    return { status: 'ok', value: { kind: 'absent' } }
  }
  return { status: 'ok', value: { kind: 'token', slackUserId: found.value.slackUserId } }
}

/** OIDC wins. A rejection does not fall through to email. Both branches call `users.info`. */
export async function resolveMentionIdentity(
  ctx: SlackContext,
  access: BotAccess,
  user: SlackUser,
): Promise<SlackOutcome<MentionIdentity>> {
  const [link] = await ctx.db
    .select({ slackUserId: slackUserLinks.slackUserId })
    .from(slackUserLinks)
    .where(owned(slackUserLinks, access, user.id))
    .limit(1)
  if (!link) return emailMention(ctx, access, user)
  const confirmed = await confirmActive(ctx, access, link.slackUserId)
  if (confirmed.status !== 'ok') return confirmed
  return confirmed.value
    ? { status: 'ok', value: { kind: 'token', slackUserId: link.slackUserId } }
    : { status: 'ok', value: { kind: 'absent' } }
}
