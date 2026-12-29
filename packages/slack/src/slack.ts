import { createDb } from '@kit/db'
import { checkChannelAudience } from './audience'
import { beginAuthorization, completeAuthorization } from './authorize'
import { openBot } from './bot'
import { checkChannel, listChannels } from './channels'
import { assertSlackOptions } from './config'
import { disconnect } from './disconnect'
import { slackDrizzleSchema } from './drizzle-schema'
import { permanent } from './failures'
import { readChannelHistory } from './history'
import { resolveIdentity } from './identity'
import { userInput } from './inputs'
import { unlinkUser } from './link'
import { mentionOnChannel } from './mention'
import { createSlackJwks } from './oidc'
import { postMessage } from './post'
import { installationByOrg, type SlackContext, toView } from './store'
import type { Slack, SlackOptions } from './types'
import { createVault } from './vault'

/**
 * The Slack capability of one deployment. Construction validates the configuration and keyring;
 * every call is scoped by the App's server-side Organization and installation reference.
 */
export function createSlack(options: SlackOptions): Slack {
  assertSlackOptions(options)
  const ctx: SlackContext = {
    options,
    db: createDb(options.database, slackDrizzleSchema),
    vault: createVault(options.keyring, options.crypto, options.deploymentId),
    jwks: createSlackJwks(options.fetch),
    async emit(event) {
      try {
        await options.audit(event)
      } catch {
        // The local decision is final; a failed audit never repeats a Slack effect.
        console.error(JSON.stringify({ event: 'slack.audit_failed', action: event.action }))
      }
    },
  }
  return {
    beginAuthorization: (input) => beginAuthorization(ctx, input),
    completeAuthorization: (input) => completeAuthorization(ctx, input),
    async installation(orgId) {
      if (typeof orgId !== 'string') return null
      const row = await installationByOrg(ctx.db, orgId)
      return row ? toView(row) : null
    },
    disconnect: (input) => disconnect(ctx, input),
    async resolveUser(input) {
      const user = userInput.safeParse(input.user)
      if (!user.success) return permanent('identity_unavailable')
      const access = await openBot(ctx, input)
      if (access.status !== 'ok') return access
      return resolveIdentity(ctx, access.value, user.data)
    },
    unlinkUser: (input) => unlinkUser(ctx, input),
    listChannels: (input) => listChannels(ctx, input),
    checkChannel: (input) => checkChannel(ctx, input),
    checkChannelAudience: (input, options) => checkChannelAudience(ctx, input, options),
    postMessage: (input) => postMessage(ctx, input),
    readChannelHistory: (input) => readChannelHistory(ctx, input),
    mentionOnChannel: (input) => mentionOnChannel(ctx, input),
  }
}
