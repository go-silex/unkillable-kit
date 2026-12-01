import { OpenAPIHono } from '@hono/zod-openapi'
import { AppError } from '@kit/core'
import type { SlackSessionActor } from '@kit/slack'
import type { Context } from 'hono'
import { invalidRequest } from '../lib/openapi'
import { raise, sessionUser, slackFor, slackOrigin, writeSlackAudit } from '../lib/slack-app'
import { authorization } from '../middleware/authorization'
import type { AppEnv } from '../types'
import {
  channelsGet,
  installationAuthorize,
  installationCallback,
  installationDelete,
  installationGet,
  linkAuthorize,
  linkCallback,
  linkDelete,
  linkGet,
} from './slack.schemas'

const invalid = invalidRequest('Invalid request')

function actor(c: Context<AppEnv>, orgId: string): SlackSessionActor {
  const view = authorization.view(c)
  if (view.delegation) throw AppError.forbidden('A direct session is required')
  const identity = view.identity
  if (identity?.method !== 'session') throw AppError.unauthorized()
  if (view.organization?.id !== orgId) throw AppError.notFound()
  return { orgId, userId: identity.subject, sessionId: identity.sessionId }
}

async function slack(c: Context<AppEnv>, orgId: string) {
  return slackFor(c.env, orgId, (event) => writeSlackAudit(c.env, event))
}

function screen(c: Context<AppEnv>, path: string, failed: boolean): Response {
  const url = new URL(path, slackOrigin(c.env))
  url.searchParams.set('result', failed ? 'failed' : 'ok')
  return new Response(null, {
    status: 303,
    headers: { location: url.toString(), 'cache-control': 'no-store' },
  })
}

export const slackRoutes = new OpenAPIHono<AppEnv>()

slackRoutes.openapi(
  installationGet,
  async (c) => {
    const { orgId } = c.req.valid('param')
    actor(c, orgId)
    const installation = await (await slack(c, orgId)).installation(orgId)
    return c.json({ installation, requestId: c.get('requestId') }, 200)
  },
  invalid,
)

slackRoutes.openapi(
  installationAuthorize,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const value = raise(
      await (await slack(c, orgId)).beginAuthorization({
        actor: actor(c, orgId),
        purpose: 'installation',
      }),
    )
    return c.json({ ...value, requestId: c.get('requestId') }, 200)
  },
  invalid,
)

slackRoutes.openapi(
  installationCallback,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const query = c.req.valid('query')
    const outcome = await (await slack(c, orgId)).completeAuthorization({
      actor: actor(c, orgId),
      purpose: 'installation',
      callback: query.code
        ? { state: query.state, code: query.code }
        : { state: query.state, error: query.error! },
    })
    return screen(c, `/orgs/${orgId}/slack`, outcome.status !== 'ok')
  },
  invalid,
)

slackRoutes.openapi(
  installationDelete,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const body = c.req.valid('json')
    raise(
      await (await slack(c, orgId)).disconnect({
        ...body,
        orgId,
        actorUserId: actor(c, orgId).userId,
      }),
    )
    return c.json({ disconnected: true as const, requestId: c.get('requestId') }, 200)
  },
  invalid,
)

slackRoutes.openapi(
  channelsGet,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const query = c.req.valid('query')
    const installation = await (await slack(c, orgId)).installation(orgId)
    if (!installation) throw AppError.notFound()
    const page = raise(await (await slack(c, orgId)).listChannels({ ...installation, ...query }))
    return c.json(
      { items: [...page.items], nextCursor: page.nextCursor, requestId: c.get('requestId') },
      200,
    )
  },
  invalid,
)

slackRoutes.openapi(
  linkGet,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const session = actor(c, orgId)
    const installation = await (await slack(c, orgId)).installation(orgId)
    if (!installation)
      return c.json({ source: 'none' as const, requestId: c.get('requestId') }, 200)
    const row = await sessionUser(c.env, session.userId)
    if (!row) throw AppError.notFound()
    const match = raise(
      await (await slack(c, orgId)).resolveUser({
        ...installation,
        user: { id: session.userId, email: row.email, emailVerified: row.emailVerified },
      }),
    )
    if (match.kind === 'linked')
      return c.json(
        { source: match.source, slackUserId: match.slackUserId, requestId: c.get('requestId') },
        200,
      )
    return c.json(
      { source: 'none' as const, reason: match.reason, requestId: c.get('requestId') },
      200,
    )
  },
  invalid,
)

slackRoutes.openapi(
  linkAuthorize,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const value = raise(
      await (await slack(c, orgId)).beginAuthorization({
        actor: actor(c, orgId),
        purpose: 'user_link',
      }),
    )
    return c.json({ ...value, requestId: c.get('requestId') }, 200)
  },
  invalid,
)

slackRoutes.openapi(
  linkCallback,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const query = c.req.valid('query')
    const outcome = await (await slack(c, orgId)).completeAuthorization({
      actor: actor(c, orgId),
      purpose: 'user_link',
      callback: query.code
        ? { state: query.state, code: query.code }
        : { state: query.state, error: query.error! },
    })
    return screen(c, '/settings/slack', outcome.status !== 'ok')
  },
  invalid,
)

slackRoutes.openapi(
  linkDelete,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const session = actor(c, orgId)
    const installation = await (await slack(c, orgId)).installation(orgId)
    if (!installation) throw AppError.notFound()
    raise(await (await slack(c, orgId)).unlinkUser({ ...installation, userId: session.userId }))
    return c.json({ unlinked: true as const, requestId: c.get('requestId') }, 200)
  },
  invalid,
)
