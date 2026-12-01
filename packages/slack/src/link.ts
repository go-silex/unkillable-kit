import { and, eq, exists, sql } from 'drizzle-orm'
import { OIDC_ISSUER } from './config'
import {
  type SlackInstallationRow,
  type SlackOAuthTransactionRow,
  slackEmailMatches,
  slackInstallations,
  slackUserLinks,
} from './drizzle-schema'
import { permanent } from './failures'
import { verifyIdentity } from './oidc'
import { installationAt, type SlackContext } from './store'
import type { SlackInstallationRef, SlackOutcome, SlackSessionActor } from './types'

/**
 * OIDC proof, then a link written only while the installation is still active at the
 * transaction's generation and workspace (state and generation reloaded at commit).
 */
export async function completeUserLink(
  ctx: SlackContext,
  actor: SlackSessionActor,
  row: SlackOAuthTransactionRow,
  code: string,
): Promise<SlackOutcome<Readonly<{ installation: SlackInstallationRow; slackUserId: string }>>> {
  const identity = await verifyIdentity(ctx, row, code)
  if (identity.status !== 'ok') return identity
  const ref = {
    orgId: actor.orgId,
    installationId: row.installationId!,
    generation: row.generation!,
  }
  const installation = await installationAt(ctx.db, ref)
  if (installation?.status !== 'active') return permanent('installation_unavailable')
  if (installation.teamId !== identity.value.teamId) return permanent('identity_invalid')
  const now = ctx.options.now()
  const i = slackInstallations
  const { subject, teamId } = identity.value
  // The explicit link takes precedence: this User's email hint goes first, so a failure after
  // the link commits cannot leave an unaudited link behind.
  await ctx.db
    .delete(slackEmailMatches)
    .where(
      and(
        eq(slackEmailMatches.installationId, ref.installationId),
        eq(slackEmailMatches.orgId, ref.orgId),
        eq(slackEmailMatches.userId, actor.userId),
        eq(slackEmailMatches.generation, ref.generation),
      ),
    )
  const written = await ctx.db.all(sql`INSERT INTO slack_user_links
    (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at)
    SELECT ${ref.installationId}, ${ref.orgId}, ${actor.userId}, ${teamId}, ${OIDC_ISSUER},
      ${subject}, ${subject}, ${now}, ${now}
    WHERE EXISTS (SELECT 1 FROM ${i} WHERE ${i.id} = ${ref.installationId}
      AND ${i.orgId} = ${ref.orgId} AND ${i.generation} = ${ref.generation}
      AND ${i.status} = 'active' AND ${i.teamId} = ${teamId})
    ON CONFLICT (installation_id, org_id, user_id) DO UPDATE SET
      team_id = excluded.team_id, issuer = excluded.issuer, subject = excluded.subject,
      slack_user_id = excluded.slack_user_id, updated_at = excluded.updated_at
    RETURNING user_id`)
  if (written.length !== 1) return permanent('installation_unavailable')
  await ctx.emit({
    action: 'slack.user_linked',
    orgId: ref.orgId,
    installationId: ref.installationId,
    actorUserId: actor.userId,
    subjectUserId: actor.userId,
    meta: { generation: ref.generation },
  })
  return { status: 'ok', value: { installation, slackUserId: subject } }
}

/** Removes the explicit link and the email hint; email matching may resume. Not a Slack opt-out. */
export async function unlinkUser(
  ctx: SlackContext,
  input: SlackInstallationRef & Readonly<{ userId: string }>,
): Promise<SlackOutcome<Readonly<{ unlinked: true }>>> {
  const ref = {
    orgId: input.orgId,
    installationId: input.installationId,
    generation: input.generation,
  }
  if (typeof input.userId !== 'string' || input.userId === '')
    return permanent('identity_unavailable')
  if (!(await installationAt(ctx.db, ref))) return permanent('installation_unavailable')
  const { db } = ctx
  // Both deletes hold only while this generation is current: a stale unlink never touches the
  // links or hints of a newer generation.
  const current = exists(
    db
      .select({ one: sql`1` })
      .from(slackInstallations)
      .where(
        and(
          eq(slackInstallations.id, ref.installationId),
          eq(slackInstallations.orgId, ref.orgId),
          eq(slackInstallations.generation, ref.generation),
        ),
      ),
  )
  const [removed] = await db.batch([
    db
      .delete(slackUserLinks)
      .where(
        and(
          eq(slackUserLinks.installationId, ref.installationId),
          eq(slackUserLinks.orgId, ref.orgId),
          eq(slackUserLinks.userId, input.userId),
          current,
        ),
      )
      .returning({ userId: slackUserLinks.userId }),
    db
      .delete(slackEmailMatches)
      .where(
        and(
          eq(slackEmailMatches.installationId, ref.installationId),
          eq(slackEmailMatches.orgId, ref.orgId),
          eq(slackEmailMatches.userId, input.userId),
          current,
        ),
      ),
  ])
  if (removed.length === 0 && !(await installationAt(db, ref)))
    return permanent('installation_unavailable')
  // An email hint is not an explicit consent: only a removed link is audited.
  if (removed.length === 1)
    await ctx.emit({
      action: 'slack.user_unlinked',
      orgId: ref.orgId,
      installationId: ref.installationId,
      actorUserId: input.userId,
      subjectUserId: input.userId,
      meta: { generation: ref.generation },
    })
  return { status: 'ok', value: { unlinked: true } }
}
