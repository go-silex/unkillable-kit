import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { AppError } from '@kit/core'
import type { MiddlewareHandler } from 'hono'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { strictQuery } from '../lib/strict-query'
import { authorization } from '../middleware/authorization'
import { listPersonalRepresentationJournal } from '../services/impersonation'
import type { AppEnv } from '../types'

const query = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict()

const journalHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header('Cache-Control', 'private, no-store')
  await next()
}

const route = createRoute({
  method: 'get',
  path: '/api/me/representation-journal',
  tags: ['impersonation'],
  summary: 'List the personal representation journal',
  security: sessionOnlySecurity,
  middleware: [
    journalHeaders,
    authorization.requireSession,
    strictQuery(['limit', 'cursor']),
  ] as const,
  request: { query },
  responses: {
    200: {
      description: 'Cursor page of representation starts',
      content: {
        'application/json': {
          schema: z.object({
            items: z.array(z.object({ actorName: z.string(), startedAt: z.number() })),
            nextCursor: z.string().nullable(),
            requestId: z.string(),
          }),
        },
      },
    },
    ...validationErrorResponse,
    ...authErrorResponses,
    409: errorResponse('Impersonation context changed'),
  },
})

export const representationJournalRoutes = new OpenAPIHono<AppEnv>()
representationJournalRoutes.openapi(
  route,
  async (c) => {
    const view = authorization.view(c)
    if (
      view.delegation ||
      view.identity?.method !== 'session' ||
      /^\s*Bearer\b/i.test(c.req.header('authorization') ?? '')
    )
      throw AppError.forbidden('Personal session required')
    const result = await listPersonalRepresentationJournal(
      c.get('db')!,
      view.identity.subject,
      view.identity.sessionId,
      c.req.valid('query'),
    )
    if (result.blocked) throw AppError.forbidden('Personal session required')
    return c.json(
      {
        items: result.items,
        nextCursor: result.nextCursor,
        requestId: c.get('requestId'),
      },
      200,
    )
  },
  invalidRequest('Invalid query'),
)
