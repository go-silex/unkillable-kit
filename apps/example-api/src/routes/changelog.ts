import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { CHANGELOG_MEDIA_TYPES, changelogView, changelogViewSchema } from '@kit/changelog'
import { serveChangelogMedia } from '@kit/changelog/server'
import { StorageClient } from '@kit/storage'
import { catalog } from '../changelog/catalog'
import {
  authErrorResponses,
  errorResponse,
  invalidRequest,
  sessionOnlySecurity,
  validationErrorResponse,
} from '../lib/openapi'
import { requireSession } from '../middleware/require-session'
import type { AppEnv } from '../types'

export const changelogRoutes = new OpenAPIHono<AppEnv>()

changelogRoutes.use('/api/changelog', requireSession)
changelogRoutes.use('/api/changelog/*', requireSession)

const listChangelog = createRoute({
  method: 'get',
  path: '/api/changelog',
  tags: ['changelog'],
  summary: 'List localized release notes',
  security: sessionOnlySecurity,
  request: { query: z.object({ locale: z.string().max(64).optional() }) },
  responses: {
    200: {
      description: 'The localized changelog, newest release first',
      content: { 'application/json': { schema: changelogViewSchema } },
    },
    ...authErrorResponses,
    ...validationErrorResponse,
  },
})

const mediaContent = Object.fromEntries(
  Object.values(CHANGELOG_MEDIA_TYPES).map((type) => [
    type,
    { schema: { type: 'string', format: 'binary' } as const },
  ]),
)
const contentRange = {
  'Content-Range': { schema: { type: 'string' } as const },
}

const getChangelogMedia = createRoute({
  method: 'get',
  path: '/api/changelog/media/{key}',
  tags: ['changelog'],
  summary: 'Stream an illustration listed in the changelog',
  security: sessionOnlySecurity,
  request: { params: z.object({ key: z.string() }) },
  responses: {
    200: { description: 'The complete object', content: mediaContent },
    206: { description: 'A single byte range', content: mediaContent, headers: contentRange },
    304: { description: 'The cached object is still current' },
    404: errorResponse('Media is not listed in the changelog or the stored object is missing'),
    416: { description: 'The requested byte range is unsatisfiable', headers: contentRange },
    ...authErrorResponses,
  },
})

changelogRoutes.openapi(
  listChangelog,
  (c) => {
    const { locale } = c.req.valid('query')
    c.header('Cache-Control', 'private, no-cache')
    return c.json(
      changelogView(catalog, { locale, mediaUrl: (key) => `/api/changelog/media/${key}` }),
    )
  },
  invalidRequest('Invalid changelog query'),
)

changelogRoutes.openapi(getChangelogMedia, (c) =>
  serveChangelogMedia({
    request: c.req.raw,
    key: c.req.valid('param').key,
    catalog,
    storage: new StorageClient(c.env.BUCKET, 'changelog'),
  }),
)
