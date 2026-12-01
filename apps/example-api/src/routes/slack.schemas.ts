import { createRoute } from '@hono/zod-openapi'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  notFoundErrorResponse,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { requireOrgCapability, requireOrgContext } from '../middleware/org-context'
import { requireAuth } from '../middleware/require-auth'
import { requireSession } from '../middleware/require-session'
import { identitySchema } from './notifications/shared.schemas'

const orgParams = z.strictObject({ orgId: identitySchema })
const empty = z.strictObject({})
const callbackQuery = z
  .strictObject({
    state: z.string().min(1).max(2048),
    code: z.string().min(1).max(2048).optional(),
    error: z.string().min(1).max(128).optional(),
  })
  .refine((query) => Number(Boolean(query.code)) + Number(Boolean(query.error)) === 1)
const disconnectBody = z.strictObject({
  installationId: z.string().min(1).max(64),
  generation: z.number().int().positive(),
})
const channelQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().min(1).max(2048).optional(),
})
const errors = {
  ...validationErrorResponse,
  ...authErrorResponses,
  ...notFoundErrorResponse,
  409: errorResponse('Workspace conflict'),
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
const member = [requireAuth, requireSession, requireOrgContext()]

export const installationGet = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/slack/installation',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: { params: orgParams },
  responses: {
    200: json(
      z.object({ installation: z.unknown().nullable(), requestId: z.string() }),
      'Installation',
    ),
    ...errors,
  },
})
export const installationAuthorize = createRoute({
  method: 'post',
  path: '/api/orgs/{orgId}/slack/installation/authorize',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: {
    params: orgParams,
    body: { required: true, content: { 'application/json': { schema: empty } } },
  },
  responses: {
    200: json(
      z.object({ authorizationUrl: z.string(), expiresAt: z.number(), requestId: z.string() }),
      'Authorize',
    ),
    ...errors,
  },
})
export const installationCallback = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/slack/installation/callback',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: { params: orgParams, query: callbackQuery },
  responses: { 303: { description: 'Fixed organization screen' }, ...errors },
})
export const installationDelete = createRoute({
  method: 'delete',
  path: '/api/orgs/{orgId}/slack/installation',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: {
    params: orgParams,
    body: { required: true, content: { 'application/json': { schema: disconnectBody } } },
  },
  responses: {
    200: json(z.object({ disconnected: z.literal(true), requestId: z.string() }), 'Disconnected'),
    ...errors,
  },
})
export const channelsGet = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/slack/channels',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: admin,
  request: { params: orgParams, query: channelQuery },
  responses: {
    200: json(
      z.object({
        items: z.array(z.unknown()),
        nextCursor: z.string().nullable(),
        requestId: z.string(),
      }),
      'Channels',
    ),
    ...errors,
  },
})
export const linkGet = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/slack/me/link',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: member,
  request: { params: orgParams },
  responses: {
    200: json(
      z.object({
        source: z.enum(['oidc', 'email', 'none']),
        slackUserId: z.string().optional(),
        reason: z.string().optional(),
        requestId: z.string(),
      }),
      'Link',
    ),
    ...errors,
  },
})
export const linkAuthorize = createRoute({
  method: 'post',
  path: '/api/orgs/{orgId}/slack/me/link/authorize',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: member,
  request: {
    params: orgParams,
    body: { required: true, content: { 'application/json': { schema: empty } } },
  },
  responses: {
    200: json(
      z.object({ authorizationUrl: z.string(), expiresAt: z.number(), requestId: z.string() }),
      'Link authorize',
    ),
    ...errors,
  },
})
export const linkCallback = createRoute({
  method: 'get',
  path: '/api/orgs/{orgId}/slack/me/link/callback',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: member,
  request: { params: orgParams, query: callbackQuery },
  responses: { 303: { description: 'Fixed settings screen' }, ...errors },
})
export const linkDelete = createRoute({
  method: 'delete',
  path: '/api/orgs/{orgId}/slack/me/link',
  tags: ['slack'],
  security: sessionOnlySecurity,
  middleware: member,
  request: { params: orgParams },
  responses: {
    200: json(z.object({ unlinked: z.literal(true), requestId: z.string() }), 'Unlinked'),
    ...errors,
  },
})
