import { RATE_LIMIT_MAX_WINDOW_MS } from '@kit/auth/repos/rate-limit'
import { rateLimitBuckets } from '@kit/auth/schema'
import { createDb } from '@kit/db'
import { afterEach, expect, it, vi } from 'vitest'
import worker from './index'
import { schema } from './platform/types'
import { createStarterHttpFixture, starterTestOrigin as origin } from './test/d1-route-fixture'

afterEach(() => vi.useRealTimers())

it('the Cron purges the throttle rows of a sign-in never retried, not live ones', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 0, 1))
  const { env, request } = createStarterHttpFixture()
  const db = createDb(env.DB, schema)
  const signIn = async (ip: string, email: string) => {
    const res = await request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ email, password: crypto.randomUUID() }),
    })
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
    env,
  )
  expect((await keys()).sort()).toEqual(live.sort())
})
