import { RATE_LIMIT_MAX_WINDOW_MS } from '@kit/auth/repos/rate-limit'
import { rateLimitBuckets } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { afterEach, expect, it, vi } from 'vitest'
import { createApp } from './app'
import { schema } from './db/schema'
import type { Env } from './env'
import worker from './index'
import { createMemoryEnv } from './test/memory-env'

const ORIGIN = 'http://localhost:5173'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('the hourly Cron purges the throttle rows of a sign-in never retried, not live ones', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 0, 1))
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const env = createMemoryEnv({ CORS_ORIGINS: ORIGIN })
  const db = createDb(env.DB as unknown as D1Database, schema)
  const app = createApp()
  const signIn = async (ip: string, email: string) => {
    const res = await app.request(
      '/api/auth/sign-in/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN, 'cf-connecting-ip': ip },
        body: JSON.stringify({ email, password: crypto.randomUUID() }),
      },
      env,
    )
    expect(res.status).toBe(401)
  }
  const keys = async () => (await db.select().from(rateLimitBuckets)).map((row) => row.bucketKey)

  // A third party's address, typed once and never again: an address row and an e-mail row.
  await signIn('198.51.100.7', 'someone@example.test')
  const once = await keys()
  expect(once.map((key) => key.split(':')[0]).sort()).toEqual(['ba-auth', 'ba-auth-email'])

  vi.setSystemTime(Date.now() + RATE_LIMIT_MAX_WINDOW_MS)
  await signIn('198.51.100.8', 'other@example.test')
  const live = (await keys()).filter((key) => !once.includes(key))
  expect(live).toHaveLength(2)

  await worker.scheduled(
    { cron: '0 * * * *', scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
    env as unknown as Env,
    {} as ExecutionContext,
  )
  expect((await keys()).sort()).toEqual(live.sort())
})
