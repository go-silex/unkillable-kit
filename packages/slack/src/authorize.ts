import * as z from 'zod'
import { installationScopes, OAUTH_AUTHORIZE_URL, OIDC_AUTHORIZE_URL } from './config'
import type { SlackOAuthTransactionRow } from './drizzle-schema'
import { permanent } from './failures'
import { completeInstallation } from './install'
import { completeUserLink } from './link'
import { installationByOrg, type SlackContext, toView } from './store'
import { consumeTransaction, openTransaction, releaseTransaction } from './transactions'
import type {
  SlackAuthorizationPurpose,
  SlackCallback,
  SlackInstallationView,
  SlackOutcome,
  SlackSessionActor,
} from './types'

const id = z.string().min(1).max(256)
const actorSchema = z.object({ orgId: id, userId: id, sessionId: z.string().min(1).max(1024) })
const purposeSchema = z.enum(['installation', 'user_link'])
/** Exactly `code` or `error` beside `state`. */
const callbackSchema = z.union([
  z.strictObject({ state: z.string().max(64), code: z.string().regex(/^[!-~]{1,512}$/) }),
  z.strictObject({ state: z.string().max(64), error: z.string().min(1).max(128) }),
])

/**
 * Server-side flow start for the App's authenticated session. Installation: a reinstall is
 * bound to the current `active` generation; `disconnecting`/`revoked` must finish disconnecting
 * first. User link: requires the active installation, adds a nonce and the workspace hint.
 */
export async function beginAuthorization(
  ctx: SlackContext,
  input: Readonly<{ actor: SlackSessionActor; purpose: SlackAuthorizationPurpose }>,
): Promise<SlackOutcome<Readonly<{ authorizationUrl: string; expiresAt: number }>>> {
  const actor = actorSchema.safeParse(input.actor)
  const purpose = purposeSchema.safeParse(input.purpose)
  if (!(actor.success && purpose.success)) return permanent('flow_invalid')
  const current = await installationByOrg(ctx.db, actor.data.orgId)
  if (current && current.status !== 'active') return permanent('installation_unavailable')
  if (!current && purpose.data === 'user_link') return permanent('installation_unavailable')
  const bound = current
    ? {
        installationId: current.id,
        generation: current.generation,
        expectedTeamId: current.teamId,
      }
    : null
  const flow = await openTransaction(ctx, actor.data, purpose.data, bound)
  const { clientId, installationRedirectUri, userLinkRedirectUri } = ctx.options.oauth
  const url = new URL(purpose.data === 'installation' ? OAUTH_AUTHORIZE_URL : OIDC_AUTHORIZE_URL)
  const query =
    purpose.data === 'installation'
      ? {
          client_id: clientId,
          scope: installationScopes(ctx.options.history === true).join(','),
          redirect_uri: installationRedirectUri,
        }
      : {
          response_type: 'code',
          scope: 'openid',
          client_id: clientId,
          redirect_uri: userLinkRedirectUri,
          nonce: flow.nonce!,
          team: current!.teamId,
        }
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  url.searchParams.set('state', flow.state)
  return { status: 'ok', value: { authorizationUrl: url.toString(), expiresAt: flow.expiresAt } }
}

type Completed = SlackOutcome<
  Readonly<{ installation: SlackInstallationView; linkedSlackUserId?: string }>
>

/** State consumed once, bindings judged, then the purpose's exchange and commit. */
export async function completeAuthorization(
  ctx: SlackContext,
  input: Readonly<{
    actor: SlackSessionActor
    purpose: SlackAuthorizationPurpose
    callback: SlackCallback
  }>,
): Promise<Completed> {
  const actor = actorSchema.safeParse(input.actor)
  const purpose = purposeSchema.safeParse(input.purpose)
  const callback = callbackSchema.safeParse(input.callback)
  if (!(actor.success && purpose.success && callback.success)) return permanent('flow_invalid')
  const row = await consumeTransaction(ctx, actor.data, purpose.data, callback.data.state)
  if (!row) return permanent('flow_invalid')
  try {
    if ('error' in callback.data) return permanent('flow_invalid', callback.data.error)
    return await finish(ctx, actor.data, row, callback.data.code)
  } finally {
    await releaseTransaction(ctx, row)
  }
}

async function finish(
  ctx: SlackContext,
  actor: SlackSessionActor,
  row: SlackOAuthTransactionRow,
  code: string,
): Promise<Completed> {
  if (row.purpose === 'installation') {
    const done = await completeInstallation(ctx, actor, row, code)
    return done.status === 'ok'
      ? { status: 'ok', value: { installation: toView(done.value) } }
      : done
  }
  const linked = await completeUserLink(ctx, actor, row, code)
  return linked.status === 'ok'
    ? {
        status: 'ok',
        value: {
          installation: toView(linked.value.installation),
          linkedSlackUserId: linked.value.slackUserId,
        },
      }
    : linked
}
