import {
  and,
  eq,
  exists,
  getTableColumns,
  isNotNull,
  isNull,
  lte,
  type SQL,
  sql,
} from 'drizzle-orm'
import * as z from 'zod'
import { settle } from './bot'
import { installationScopes, SLACK_ID } from './config'
import {
  type SlackInstallationRow,
  type SlackOAuthTransactionRow,
  slackEmailMatches,
  slackInstallations,
  slackOAuthTransactions,
} from './drizzle-schema'
import { classifyProviderError, EXCHANGE_CONFIG, EXCHANGE_FLOW, permanent } from './failures'
import { callSlack } from './http'
import { authorityRefusal, installerAuthority } from './install-authority'
import { type SlackContext, type SlackDb, sealedWrite } from './store'
import type { SlackFailure, SlackOutcome, SlackSessionActor } from './types'

const t = slackInstallations

/** Enterprise Grid in any form, or ambiguous metadata, fails closed. */
const notGrid = z.object({ is_enterprise_install: z.literal(false), enterprise: z.null() })
const access = z.object({
  app_id: z.string(),
  token_type: z.literal('bot'),
  access_token: z.string().min(1).max(512),
  scope: z.string().max(4096),
  bot_user_id: z.string().regex(SLACK_ID),
  team: z.object({ id: z.string().regex(SLACK_ID), name: z.string().min(1).max(256) }),
})
type Granted = z.infer<typeof access>

/** After state consumption a failure needs a new user flow: never a replay of the code. */
export function final(failure: SlackFailure): SlackFailure {
  return permanent(failure.code, failure.providerCode)
}

/** Exchange answers specific to the authorization code; everything else is classified as usual. */
export function exchangeFailure(error: string): SlackFailure {
  if (EXCHANGE_FLOW.has(error)) return permanent('flow_invalid', error)
  if (EXCHANGE_CONFIG.has(error)) return permanent('configuration_invalid', error)
  return final(classifyProviderError(error))
}

/** Persisted provider strings never carry a secret of the exchange, even if a reply echoes one. */
function echoesSecret(granted: Granted, secrets: readonly string[]): boolean {
  const persisted = [granted.team.name, granted.team.id, granted.app_id, granted.bot_user_id]
  return persisted.some((value) => secrets.some((secret) => value.includes(secret)))
}

async function exchange(ctx: SlackContext, code: string): Promise<SlackOutcome<Granted>> {
  const { clientId, clientSecret, installationRedirectUri, expectedAppId } = ctx.options.oauth
  const response = await callSlack(
    ctx.options.fetch,
    'oauth.v2.access',
    { kind: 'client', clientId, clientSecret },
    { form: { code, redirect_uri: installationRedirectUri } },
  )
  if (response.kind === 'error') return exchangeFailure(response.error)
  const result = settle(response)
  if (result.status !== 'ok') return final(result)
  const body = result.value
  if (!notGrid.safeParse(body).success) return permanent('workspace_unsupported')
  // Slack token rotation (expiring tokens with refresh) is not handled: refuse it.
  if (body.expires_in !== undefined || body.refresh_token !== undefined)
    return permanent('configuration_invalid')
  const granted = access.safeParse(body)
  if (!granted.success) return permanent('invalid_response')
  if (granted.data.app_id !== expectedAppId) return permanent('configuration_invalid')
  if (echoesSecret(granted.data, [granted.data.access_token, clientSecret, code]))
    return permanent('invalid_response')
  const scopes = new Set(granted.data.scope.split(','))
  const required = installationScopes(ctx.options.history === true)
  if (!required.every((scope) => scopes.has(scope))) return permanent('missing_scope')
  return { status: 'ok', value: granted.data }
}

/** A refused write never revokes the token: it may already be the legitimate connection's. */
async function conflict(ctx: SlackContext, orgId: string, teamId: string): Promise<SlackFailure> {
  const [owner] = await ctx.db.select({ orgId: t.orgId }).from(t).where(eq(t.teamId, teamId))
  return permanent(
    owner && owner.orgId !== orgId ? 'workspace_conflict' : 'installation_unavailable',
  )
}

function fields(granted: Granted, now: number, history: boolean) {
  return {
    teamName: granted.team.name,
    appId: granted.app_id,
    botUserId: granted.bot_user_id,
    // Only the requested scopes are recorded: unrecognized provider text is never persisted.
    grantedScopesJson: JSON.stringify([...installationScopes(history)].sort()),
    status: 'active' as const,
    statusReason: null,
    updatedAt: now,
  }
}

const tx = slackOAuthTransactions

/**
 * `INSERT … SELECT … FROM` the flow's own claimed row: a newer first install or a purge that
 * deleted it cancels the flow, so the row and its fence are one statement.
 */
function insertIfClaimed(
  db: SlackDb,
  values: typeof t.$inferInsert,
  stateHash: string,
  authority: SQL,
) {
  // Every column, in table order, bound as a constant of the select.
  const selection = Object.fromEntries(
    Object.entries(getTableColumns(t)).map(([key, column]) => [
      key,
      sql`${values[key as keyof typeof values] ?? null}`.as(column.name),
    ]),
  ) as Record<keyof typeof values, SQL.Aliased>
  return db
    .insert(t)
    .select((qb) =>
      qb
        .select(selection)
        .from(tx)
        .where(and(eq(tx.stateHash, stateHash), isNotNull(tx.consumedAt), authority)),
    )
    .returning()
}

async function firstInstall(
  ctx: SlackContext,
  row: SlackOAuthTransactionRow,
  granted: Granted,
  authority: SQL,
): Promise<SlackOutcome<SlackInstallationRow>> {
  const { orgId } = row
  const id = ctx.options.crypto.randomUUID()
  const teamId = granted.team.id
  const sealed = await ctx.vault.seal(granted.access_token, {
    orgId,
    installationId: id,
    teamId,
    generation: 1,
  })
  const now = ctx.options.now()
  const values = {
    id,
    orgId,
    teamId,
    generation: 1,
    tokenCiphertextJson: sealed,
    createdAt: now,
    ...fields(granted, now, ctx.options.history === true),
  }
  const written = await sealedWrite(() =>
    ctx.db.batch([
      insertIfClaimed(ctx.db, values, row.stateHash, authority),
      authorityRefusal(ctx.db, authority),
      // Only once this batch inserted the installation: a canceled callback must not delete a
      // newer flow that began after this one was already refused.
      ctx.db.delete(tx).where(
        and(
          eq(tx.orgId, orgId),
          isNull(tx.installationId),
          exists(
            ctx.db
              .select({ one: sql`1` })
              .from(t)
              .where(and(eq(t.id, id), eq(t.orgId, orgId), eq(t.generation, 1))),
          ),
        ),
      ),
    ]),
  )
  if (written === 'unique') return conflict(ctx, orgId, teamId)
  const [installed] = written[0]
  if (installed) return { status: 'ok', value: installed }
  return permanent(written[1].length ? 'installer_authority_lost' : 'installation_unavailable')
}

/** Same ID, `generation+1`, new envelope; fenced on the generation seen when the flow began. */
async function reinstall(
  ctx: SlackContext,
  row: SlackOAuthTransactionRow,
  granted: Granted,
  authority: SQL,
): Promise<SlackOutcome<SlackInstallationRow>> {
  const installationId = row.installationId!
  const from = row.generation!
  if (granted.team.id !== row.expectedTeamId) return permanent('workspace_conflict')
  const sealed = await ctx.vault.seal(granted.access_token, {
    orgId: row.orgId,
    installationId,
    teamId: granted.team.id,
    generation: from + 1,
  })
  const { db } = ctx
  const owner = (table: typeof slackEmailMatches | typeof tx) =>
    and(eq(table.installationId, installationId), eq(table.orgId, row.orgId))
  // Only an update from this callback can leave this freshly sealed envelope. A concurrent
  // winner may have the same next generation, but must not authorize this batch's cleanup.
  const replaced = exists(
    db
      .select({ one: sql`1` })
      .from(t)
      .where(
        and(
          eq(t.id, installationId),
          eq(t.orgId, row.orgId),
          eq(t.generation, from + 1),
          eq(t.tokenCiphertextJson, sealed),
        ),
      ),
  )
  const result = await sealedWrite(() =>
    db.batch([
      db
        .update(t)
        .set({
          generation: from + 1,
          tokenCiphertextJson: sealed,
          ...fields(granted, ctx.options.now(), ctx.options.history === true),
        })
        .where(
          and(
            eq(t.id, installationId),
            eq(t.orgId, row.orgId),
            eq(t.generation, from),
            eq(t.status, 'active'),
            eq(t.teamId, granted.team.id),
            authority,
            exists(
              db
                .select({ one: sql`1` })
                .from(tx)
                .where(and(eq(tx.stateHash, row.stateHash), isNotNull(tx.consumedAt))),
            ),
          ),
        )
        .returning(),
      authorityRefusal(db, authority),
      // Email hints and pending flows of older generations are invalidated; OIDC links stay.
      db
        .delete(slackEmailMatches)
        .where(and(owner(slackEmailMatches), lte(slackEmailMatches.generation, from), replaced)),
      db.delete(tx).where(and(owner(tx), lte(tx.generation, from), replaced)),
    ]),
  )
  if (result === 'unique') return permanent('installation_unavailable')
  const [installed] = result[0]
  if (installed) return { status: 'ok', value: installed }
  return permanent(result[1].length ? 'installer_authority_lost' : 'installation_unavailable')
}

/** Exchange, validation, encryption and commit of an installation callback. */
export async function completeInstallation(
  ctx: SlackContext,
  actor: SlackSessionActor,
  row: SlackOAuthTransactionRow,
  code: string,
): Promise<SlackOutcome<SlackInstallationRow>> {
  const granted = await exchange(ctx, code)
  if (granted.status !== 'ok') return granted
  const authority = installerAuthority(ctx.db, actor)
  const committed =
    row.installationId === null
      ? await firstInstall(ctx, row, granted.value, authority)
      : await reinstall(ctx, row, granted.value, authority)
  if (committed.status === 'ok')
    await ctx.emit({
      action: 'slack.connected',
      orgId: actor.orgId,
      installationId: committed.value.id,
      actorUserId: actor.userId,
      meta: { generation: committed.value.generation },
    })
  else if (committed.code === 'installer_authority_lost')
    await ctx.emit({
      action: 'slack.installation_refused',
      orgId: actor.orgId,
      installationId: row.installationId,
      actorUserId: actor.userId,
      meta: { reason: committed.code },
    })
  return committed
}
