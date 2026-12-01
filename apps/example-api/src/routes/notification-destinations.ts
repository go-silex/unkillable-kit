import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { AppError } from '@kit/core'
import {
  createDestination,
  deleteDestination,
  listDestinations,
  updateDestinationSelector,
} from '@kit/notifications/repos'
import type { Context } from 'hono'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  notFoundErrorResponse,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { raise, slackFor, writeSlackAudit } from '../lib/slack-app'
import {
  activeInstallation,
  assertSelectorOffered,
  destinationAddress,
  flaggedDestinationIds,
} from '../lib/slack-destinations'
import { authorization } from '../middleware/authorization'
import { requireOrgCapability, requireOrgContext } from '../middleware/org-context'
import { requireAuth } from '../middleware/require-auth'
import { requireSession } from '../middleware/require-session'
import type { AppEnv } from '../types'
import { validateAdminCursor } from './notifications/admin-validation'
import { identitySchema, rowIdSchema } from './notifications/shared.schemas'

const CHANNEL_ID = /^[CGD][A-Z0-9]{2,63}$/
const orgParams = z.strictObject({ orgId: identitySchema })
const destinationParams = orgParams.extend({ destinationId: rowIdSchema })
const selector = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all') }),
  z.strictObject({ kind: z.literal('type'), value: z.string().min(1).max(128) }),
  z.strictObject({ kind: z.literal('category'), value: z.string().min(1).max(128) }),
])
const createBody = z.strictObject({
  channel: z.string().min(1).max(64),
  externalId: z.string().min(1).max(1024),
  selector,
})
const updateBody = z.strictObject({ selector })
const pageQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
})
const destination = z.object({
  id: z.string(),
  channel: z.string(),
  externalId: z.string(),
  selector: z.unknown(),
  createdAt: z.number(),
  updatedAt: z.number(),
  available: z.boolean(),
})
const errors = {
  ...validationErrorResponse,
  ...authErrorResponses,
  ...notFoundErrorResponse,
  409: errorResponse('Destination already exists'),
}
const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
})
const admin = [
  requireAuth,
  requireSession,
  requireOrgContext(),
  requireOrgCapability('manage_notifications'),
]
const invalid = invalidRequest('Invalid request')

const listRoute = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/notification-destinations',
  tags: ['notifications'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: { params: orgParams, query: pageQuery },
  responses: {
    200: json(
      z.object({
        items: z.array(destination),
        nextCursor: z.string().nullable(),
        requestId: z.string(),
      }),
      'Destinations',
    ),
    ...errors,
  },
})
const createRouteDef = createRoute({
  method: 'post',
  path: '/api/orgs/{orgId}/notification-destinations',
  tags: ['notifications'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: {
    params: orgParams,
    body: { required: true, content: { 'application/json': { schema: createBody } } },
  },
  responses: { 201: json(z.object({ destination, requestId: z.string() }), 'Created'), ...errors },
})
const updateRoute = createRoute({
  method: 'put',
  path: '/api/orgs/{orgId}/notification-destinations/{destinationId}',
  tags: ['notifications'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: {
    params: destinationParams,
    body: { required: true, content: { 'application/json': { schema: updateBody } } },
  },
  responses: { 200: json(z.object({ destination, requestId: z.string() }), 'Updated'), ...errors },
})
const deleteRoute = createRoute({
  method: 'delete',
  path: '/api/orgs/{orgId}/notification-destinations/{destinationId}',
  tags: ['notifications'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: { params: destinationParams },
  responses: {
    200: json(z.object({ ok: z.literal(true), requestId: z.string() }), 'Deleted'),
    ...errors,
  },
})

function actor(c: Context<AppEnv>, orgId: string): string {
  const view = authorization.view(c)
  if (view.delegation) throw AppError.forbidden('A direct session is required')
  if (view.identity?.method !== 'session') throw AppError.unauthorized()
  if (view.organization?.id !== orgId) throw AppError.notFound()
  const userId = view.identity.subject
  if (!userId) throw AppError.unauthorized()
  return userId
}

function audit(c: Context<AppEnv>, orgId: string, targetId: string, now: number) {
  return {
    id: `aud_${crypto.randomUUID()}`,
    actorUserId: actor(c, orgId),
    orgId,
    targetId,
    action: 'slack.destination_created',
    meta: {},
    createdAt: now,
  }
}

function slackAddress(externalId: string): { installationId: string; slackChannelId: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(externalId)
  } catch {
    throw AppError.validation('Invalid destination address')
  }
  if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== 'slack')
    throw AppError.validation('Invalid destination address')
  const installationId = parsed[1]
  const slackChannelId = parsed[2]
  if (typeof installationId !== 'string' || typeof slackChannelId !== 'string')
    throw AppError.validation('Invalid destination address')
  if (!CHANNEL_ID.test(slackChannelId) || JSON.stringify(parsed) !== externalId)
    throw AppError.validation('Invalid destination address')
  return { installationId, slackChannelId }
}

async function admitSlack(c: Context<AppEnv>, orgId: string, externalId: string) {
  const address = slackAddress(externalId)
  const slack = await slackFor(c.env, orgId, (event) => writeSlackAudit(c.env, event))
  const installation = await slack.installation(orgId)
  if (!installation || installation.installationId !== address.installationId)
    throw AppError.notFound()
  raise(await slack.checkChannel({ ...installation, slackChannelId: address.slackChannelId }))
  return installation
}

export const notificationDestinationRoutes = new OpenAPIHono<AppEnv>()

notificationDestinationRoutes.openapi(
  listRoute,
  async (c) => {
    const { orgId } = c.req.valid('param')
    actor(c, orgId)
    const query = c.req.valid('query')
    validateAdminCursor(query.cursor)
    const db = c.get('db')!
    const page = await listDestinations(db, orgId, query)
    const flagged = await flaggedDestinationIds(
      db,
      orgId,
      page.items.map((item) => item.id),
    )
    const installation = await (
      await slackFor(c.env, orgId, (event) => writeSlackAudit(c.env, event))
    ).installation(orgId)
    const active = installation?.status === 'active'
    return c.json(
      {
        ...page,
        items: page.items.map((item) => ({
          ...item,
          available: item.channel !== 'slack' || (active && !flagged.has(item.id)),
        })),
        requestId: c.get('requestId'),
      },
      200,
    )
  },
  invalid,
)

notificationDestinationRoutes.openapi(
  createRouteDef,
  async (c) => {
    const { orgId } = c.req.valid('param')
    const body = c.req.valid('json')
    if (body.channel !== 'slack') throw AppError.validation('Invalid request')
    const db = c.get('db')!
    await assertSelectorOffered(db, orgId, body.channel, body.selector)
    await admitSlack(c, orgId, body.externalId)
    const now = Date.now()
    const id = `nd_${crypto.randomUUID()}`
    const destination = await createDestination(db, {
      ...body,
      orgId,
      id,
      now,
      audit: audit(c, orgId, id, now),
    })
    return c.json(
      { destination: { ...destination, available: true }, requestId: c.get('requestId') },
      201,
    )
  },
  invalid,
)

notificationDestinationRoutes.openapi(
  updateRoute,
  async (c) => {
    const { orgId, destinationId } = c.req.valid('param')
    const db = c.get('db')!
    const stored = await destinationAddress(db, orgId, destinationId)
    if (!stored) throw AppError.notFound()
    const selector = c.req.valid('json').selector
    await assertSelectorOffered(db, orgId, stored.channel, selector)
    const admitted =
      stored.channel === 'slack' ? await admitSlack(c, orgId, stored.externalId) : null
    const now = Date.now()
    const destination = await updateDestinationSelector(db, {
      orgId,
      id: destinationId,
      selector,
      now,
      audit: { ...audit(c, orgId, destinationId, now), action: 'slack.destination_updated' },
      ...(admitted
        ? {
            guard: activeInstallation(orgId, admitted.installationId, admitted.generation),
          }
        : {}),
    })
    if (!destination) throw AppError.notFound()
    const flagged = await flaggedDestinationIds(db, orgId, [destinationId])
    return c.json(
      {
        destination: { ...destination, available: !flagged.has(destinationId) },
        requestId: c.get('requestId'),
      },
      200,
    )
  },
  invalid,
)

notificationDestinationRoutes.openapi(
  deleteRoute,
  async (c) => {
    const { orgId, destinationId } = c.req.valid('param')
    const now = Date.now()
    const removed = await deleteDestination(c.get('db')!, orgId, destinationId, {
      ...audit(c, orgId, destinationId, now),
      action: 'slack.destination_deleted',
    })
    if (!removed) throw AppError.notFound()
    return c.json({ ok: true as const, requestId: c.get('requestId') }, 200)
  },
  invalid,
)
