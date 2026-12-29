import { and, eq, exists, is, SQL, sql } from 'drizzle-orm'
import { OIDC_ISSUER, type SlackExclusiveUserLinks } from './config'
import {
  type SlackInstallationRow,
  type SlackOAuthTransactionRow,
  slackEmailMatches,
  slackInstallations,
  slackOAuthTransactions,
  slackUserLinks,
} from './drizzle-schema'
import { permanent } from './failures'
import { dropEmailHint, emailHint } from './identity'
import { databaseNow, memberAuthority } from './install-authority'
import { verifyIdentity } from './oidc'
import { constantRow, installationAt, type SlackContext } from './store'
import type { SlackFailure, SlackInstallationRef, SlackOutcome, SlackSessionActor } from './types'

type Proof = Readonly<{ ref: SlackInstallationRef; teamId: string; subject: string }>

function currentInstallation({ ref, teamId }: Proof): SQL {
  const i = slackInstallations
  return sql`EXISTS (SELECT 1 FROM ${i} WHERE ${i.id} = ${ref.installationId}
      AND ${i.orgId} = ${ref.orgId} AND ${i.generation} = ${ref.generation}
      AND ${i.status} = 'active' AND ${i.teamId} = ${teamId})`
}

/** Default policy: the latest proof replaces this User's link. */
async function replaceLink(
  ctx: SlackContext,
  actor: SlackSessionActor,
  proof: Proof,
): Promise<SlackFailure | null> {
  const now = ctx.options.now()
  // The explicit link takes precedence: this User's email hint goes first, so a failure after
  // the link commits cannot leave an unaudited link behind.
  await dropEmailHint(ctx, proof, actor.userId)
  const { ref, teamId, subject } = proof
  const written = await ctx.db.all(sql`INSERT INTO slack_user_links
    (installation_id, org_id, user_id, team_id, issuer, subject, slack_user_id, created_at, updated_at)
    SELECT ${ref.installationId}, ${ref.orgId}, ${actor.userId}, ${teamId}, ${OIDC_ISSUER},
      ${subject}, ${subject}, ${now}, ${now}
    WHERE ${currentInstallation(proof)}
    ON CONFLICT (installation_id, org_id, user_id) DO UPDATE SET
      team_id = excluded.team_id, issuer = excluded.issuer, subject = excluded.subject,
      slack_user_id = excluded.slack_user_id, updated_at = excluded.updated_at
    RETURNING user_id`)
  return written.length === 1 ? null : permanent('installation_unavailable')
}

/** The App's condition, isolated so that neither OR nor NULL can widen the write. */
function appGuard(actor: SlackSessionActor, { guard }: SlackExclusiveUserLinks): SQL {
  if (!guard) return sql`1`
  const condition: unknown = guard(actor)
  if (!is(condition, SQL)) throw new TypeError('exclusiveUserLinks.guard must return SQL')
  return sql`((${condition}) IS TRUE)`
}

/**
 * Exclusive policy: one INSERT decides everything the exchange may have outlived. The rest of
 * the batch only reads or follows its outcome, so a refusal leaves links and hints untouched.
 */
async function writeExclusiveLink(
  ctx: SlackContext,
  actor: SlackSessionActor,
  row: SlackOAuthTransactionRow,
  proof: Proof,
  policy: SlackExclusiveUserLinks,
): Promise<SlackFailure | null> {
  const { db } = ctx
  const { ref, teamId, subject } = proof
  const l = slackUserLinks
  const tx = slackOAuthTransactions
  const now = ctx.options.now()
  const installation = currentInstallation(proof)
  const flow = sql`EXISTS (SELECT 1 FROM ${tx} WHERE ${tx.stateHash} = ${row.stateHash}
    AND ${tx.consumedAt} IS NOT NULL AND ${tx.expiresAt} > ${databaseNow})`
  const authority = sql`(${memberAuthority(db, actor)} AND ${appGuard(actor, policy)})`
  const free = sql`NOT EXISTS (SELECT 1 FROM ${l} WHERE ${l.installationId} = ${ref.installationId}
    AND ${l.orgId} = ${ref.orgId}
    AND (${l.userId} = ${actor.userId} OR ${l.slackUserId} = ${subject}))`
  const values = {
    installationId: ref.installationId,
    orgId: ref.orgId,
    userId: actor.userId,
    teamId,
    issuer: OIDC_ISSUER,
    subject,
    slackUserId: subject,
    createdAt: now,
    updatedAt: now,
  }
  const [written, refusals] = await db.batch([
    db
      .insert(l)
      .select((qb) =>
        qb
          .select(constantRow(l, values))
          .from(sql`(SELECT 1)`)
          .where(and(installation, flow, authority, free)),
      )
      .returning({ userId: l.userId }),
    db
      .select({
        installation: sql<number>`${installation}`,
        flow: sql<number>`${flow}`,
        authority: sql<number>`${authority}`,
      })
      .from(sql`(SELECT 1)`)
      .where(sql`changes() = 0`),
    db.delete(slackEmailMatches).where(and(emailHint({ ref }, actor.userId), sql`changes() = 1`)),
  ])
  if (written.length === 1) return null
  const [state] = refusals
  if (!state?.installation) return permanent('installation_unavailable')
  if (!state.flow) return permanent('flow_invalid')
  return permanent(state.authority ? 'link_conflict' : 'link_authority_lost')
}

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
  const { subject, teamId } = identity.value
  const proof = { ref, teamId, subject }
  const refused = ctx.options.exclusiveUserLinks
    ? await writeExclusiveLink(ctx, actor, row, proof, ctx.options.exclusiveUserLinks)
    : await replaceLink(ctx, actor, proof)
  if (refused) return refused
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
