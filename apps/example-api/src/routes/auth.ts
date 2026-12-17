import { OpenAPIHono } from '@hono/zod-openapi'
import { createBetterAuthHandler } from '@kit/auth/hono'
import type { MiddlewareHandler } from 'hono'
import { reportAuthFailure } from '../lib/observability'
import { authorization } from '../middleware/authorization'
import type { AppEnv } from '../types'

export const authRoutes = new OpenAPIHono<AppEnv>()

// Better Auth handles its own exceptions and answers a scrubbed 5xx. A thrown error sets
// `c.error` and is reported once by the global onError instead.
const reportHandledAuthFailures: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next()
  if (c.res.status >= 500 && !c.error) reportAuthFailure(c)
}

authRoutes.all(
  '/api/auth/*',
  authorization.betterAuthMount,
  reportHandledAuthFailures,
  createBetterAuthHandler(),
)
