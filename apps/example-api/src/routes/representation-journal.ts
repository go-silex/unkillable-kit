import { createRoute, OpenAPIHono } from '@hono/zod-openapi'
import { AppError, clampListLimit, takeListPage } from '@kit/core'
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
import * as journalRepo from '../repos/representation-journal'
import { parseCreatedAtIdKeyset } from '../services/list-cursor'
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
    const result = await journalRepo.listRepresentationJournal(
      c.get('db')!,
      view.identity.subject,
      view.identity.sessionId,
      limit,
      boundary,
    )
    if (result.blocked) throw AppError.forbidden('Personal session required')
    const page = takeListPage(result.items, limit, (row) => ({
      createdAt: row.startedAt,
      id: String(row.rowid),
    }))
    return c.json(
      {
        items: page.items.map(({ actorName, startedAt }) => ({ actorName, startedAt })),
        nextCursor: page.nextCursor,
        requestId: c.get('requestId'),
      },
      200,
    )
  },
  invalidRequest('Invalid query'),
)
