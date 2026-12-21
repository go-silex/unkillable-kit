import { AppError } from '@kit/core'
import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../types'

/** Refuses a query key outside `allowed` or repeated, before the route's schema runs. */
export function strictQuery(allowed: readonly string[]): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const seen = new Set<string>()
    for (const key of new URL(c.req.url).searchParams.keys()) {
      if (!allowed.includes(key) || seen.has(key)) throw AppError.validation('Invalid query')
      seen.add(key)
    }
    await next()
  }
}
