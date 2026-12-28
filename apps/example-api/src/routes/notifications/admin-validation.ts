import { AppError } from '@kit/core'
import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../../types'

function hasUnknownKeys(value: unknown, allowed: readonly string[]): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).some((key) => !allowed.includes(key))
  )
}

function strictBody(keys: readonly string[], message: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    let body: unknown
    try {
      body = await c.req.raw.clone().json()
    } catch {
      throw AppError.validation(message)
    }
    if (hasUnknownKeys(body, keys)) throw AppError.validation(message)
    if (
      body !== null &&
      typeof body === 'object' &&
      'selector' in body &&
      hasUnknownKeys(body.selector, ['kind', 'value'])
    )
      throw AppError.validation(message)
    await next()
  }
}

export const strictAdminBody = strictBody(
  ['selector', 'channel', 'enabled', 'locked'],
  'Invalid request body',
)
export const strictUserBody = strictBody(
  ['selector', 'channel', 'enabled'],
  'Invalid notification rule',
)
