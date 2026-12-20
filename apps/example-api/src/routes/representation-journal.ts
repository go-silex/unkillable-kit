import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { AppError, clampListLimit } from '@kit/core'
import type { MiddlewareHandler } from 'hono'
import * as z from 'zod'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { authorization } from '../middleware/authorization'
import { parseCreatedAtIdKeyset } from '../services/list-cursor'
import { listPersonalRepresentationJournal } from '../services/representation-journal'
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

const strictJournalQuery: MiddlewareHandler<AppEnv> = async (c, next) => {
  const keys = [...new URL(c.req.url).searchParams.keys()]
  if (keys.some((key) => key !== 'limit' && key !== 'cursor') || new Set(keys).size !== keys.length)
    throw AppError.validation('Invalid query')
  await next()
}

const route = createRoute({
  method: 'get',
  path: '/api/me/representation-journal',
  tags: ['impersonation'],
  summary: 'List the personal representation journal',
  security: sessionOnlySecurity,
  middleware: [journalHeaders, authorization.requireSession, strictJournalQuery] as const,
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
    const { cursor, limit: requestedLimit } = c.req.valid('query')
    const boundary = cursor === undefined ? undefined : parseCreatedAtIdKeyset(cursor)
    if (boundary && !(/^[1-9]\d*$/.test(boundary.id) && Number.isSafeInteger(Number(boundary.id))))
      throw AppError.validation('Invalid cursor')
    const limit = clampListLimit(requestedLimit)
    const result = await listPersonalRepresentationJournal(
      c.get('db')!,
      view.identity.subject,
      view.identity.sessionId,
      limit,
      boundary,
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
