import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import {
  confirmOrganizationRepresentation,
  listOrganizationRepresentationSubjects,
  startOrganizationRepresentation,
} from '@kit/auth/repos/organization-representation'
import { AppError } from '@kit/core'
import type { Context, MiddlewareHandler } from 'hono'
import * as z from 'zod'
import { EXAMPLE_APP_ID } from '../lib/app-id'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { authorization } from '../middleware/authorization'
import type { AppEnv } from '../types'

const selection = z
  .object({
    organizationId: z.string().min(1),
    subjectUserId: z.string().min(1),
    mode: z.literal('read'),
  })
  .strict()
const startBody = selection.extend({ confirmationId: z.string().min(1) }).strict()
const eligibilityQuery = z.object({ organizationId: z.string().min(1) }).strict()
const eligibilityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header('Cache-Control', 'private, no-store')
  await next()
}
const strictEligibilityQuery: MiddlewareHandler<AppEnv> = async (c, next) => {
  const keys = [...new URL(c.req.url).searchParams.keys()]
  if (keys.length !== 1 || keys[0] !== 'organizationId')
    throw AppError.validation('Invalid representation request')
  await next()
}
const responses = {
  ...validationErrorResponse,
  ...authErrorResponses,
  409: errorResponse('Impersonation context changed'),
}
const eligibility = createRoute({
  method: 'get',
  path: '/api/organization-representation/eligibility',
  tags: ['impersonation'],
  summary: 'List eligible subjects for read-only Organization representation',
  security: sessionOnlySecurity,
  middleware: [eligibilityHeaders, authorization.requireSession, strictEligibilityQuery] as const,
  request: { query: eligibilityQuery },
  responses: {
    200: {
      description: 'Eligible subjects',
      content: {
        'application/json': {
          schema: z.object({
            subjects: z.array(z.object({ id: z.string(), name: z.string() })),
            requestId: z.string(),
          }),
        },
      },
    },
    ...responses,
  },
})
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
  eligibility,
  async (c) => {
    const view = authorization.view(c)
    if (view.delegation) throw AppError.conflict('Impersonation context changed')
    if (
      view.identity?.method !== 'session' ||
      /^\s*Bearer\b/i.test(c.req.header('authorization') ?? '') ||
      !view.organizationRepresentationEnabled
    )
      throw AppError.forbidden('Representation is not permitted')
    const { organizationId } = c.req.valid('query')
    const header = c.req.header('x-org-id')
    if (header && header !== organizationId) throw AppError.forbidden('Organization mismatch')
    const subjects = await listOrganizationRepresentationSubjects(c.get('db')!, {
      appId: EXAMPLE_APP_ID,
      sessionId: view.identity.sessionId,
      actorUserId: view.identity.subject,
      organizationId,
    })
    return c.json({ subjects, requestId: c.get('requestId') }, 200)
  },
  invalidRequest('Invalid representation request'),
)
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
