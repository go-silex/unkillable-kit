import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import {
  confirmOrganizationRepresentation,
  startOrganizationRepresentation,
} from '@kit/auth/repos/organization-representation'
import { AppError } from '@kit/core'
import type { Context } from 'hono'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { authorization, EXAMPLE_APP_ID } from '../middleware/authorization'
import type { AppEnv } from '../types'

const selection = z
  .object({
    organizationId: z.string().min(1),
    subjectUserId: z.string().min(1),
    mode: z.literal('read'),
  })
  .strict()
const startBody = selection.extend({ confirmationId: z.string().min(1) }).strict()
const responses = {
  ...validationErrorResponse,
  ...authErrorResponses,
  409: errorResponse('Impersonation context changed'),
}
const confirm = createRoute({
  method: 'post',
  path: '/api/organization-representation/confirm',
  tags: ['impersonation'],
  summary: 'Confirm a read-only Organization representation',
  security: sessionOnlySecurity,
  middleware: [authorization.requireSession] as const,
  request: { body: { required: true, content: { 'application/json': { schema: selection } } } },
  responses: {
    200: {
      description: 'Confirmation',
      content: {
        'application/json': {
          schema: z.object({ confirmationId: z.string(), requestId: z.string() }),
        },
      },
    },
    ...responses,
  },
})
const start = createRoute({
  method: 'post',
  path: '/api/organization-representation/start',
  tags: ['impersonation'],
  summary: 'Start a confirmed Organization representation',
  security: sessionOnlySecurity,
  middleware: [authorization.requireSession] as const,
  request: { body: { required: true, content: { 'application/json': { schema: startBody } } } },
  responses: {
    200: {
      description: 'Representation started',
      content: {
        'application/json': {
          schema: z.object({ id: z.string(), expiresAt: z.number(), requestId: z.string() }),
        },
      },
    },
    ...responses,
  },
})

function binding(c: Context<AppEnv>, selected: z.infer<typeof selection>) {
  const view = authorization.view(c)
  if (view.delegation) throw AppError.conflict('Impersonation context changed')
  if (
    view.identity?.method !== 'session' ||
    /^\s*Bearer\b/i.test(c.req.header('authorization') ?? '')
  )
    throw AppError.forbidden('Representation is not permitted')
  if (!view.organizationRepresentationEnabled)
    throw AppError.forbidden('Representation is not permitted')
  const organizationId = c.req.header('x-org-id')
  if (organizationId && organizationId !== selected.organizationId)
    throw AppError.forbidden('Organization mismatch')
  return {
    appId: EXAMPLE_APP_ID,
    sessionId: view.identity.sessionId,
    actorUserId: view.identity.subject,
    subjectUserId: selected.subjectUserId,
    organizationId: selected.organizationId,
  }
}

export const organizationRepresentationRoutes = new OpenAPIHono<AppEnv>()
organizationRepresentationRoutes.openapi(
  confirm,
  async (c) => {
    const confirmationId = await confirmOrganizationRepresentation(
      c.get('db')!,
      binding(c, c.req.valid('json')),
    )
    if (!confirmationId) throw AppError.forbidden('Representation is not permitted')
    return c.json({ confirmationId, requestId: c.get('requestId') }, 200)
  },
  invalidRequest('Invalid representation request'),
)

organizationRepresentationRoutes.openapi(
  start,
  async (c) => {
    const selected = c.req.valid('json')
    const row = await startOrganizationRepresentation(
      c.get('db')!,
      {
        ...binding(c, selected),
        confirmationId: selected.confirmationId,
      },
      { requestId: c.get('requestId'), ip: c.req.header('cf-connecting-ip') },
    )
    if (!row) throw AppError.forbidden('Representation is not permitted')
    return c.json({ id: row.id, expiresAt: row.expiresAt, requestId: c.get('requestId') }, 200)
  },
  invalidRequest('Invalid representation request'),
)
