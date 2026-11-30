import { AppError } from '@kit/core'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rateLimitBuckets } from '../tenancy-schema'
import { createMemoryD1 } from './memory-d1'
import {
  assertRateLimit,
  clientIp,
  purgeExpiredRateLimits,
  RATE_LIMIT_MAX_WINDOW_MS,
  RATE_LIMIT_PURGE_AGE_MS,
  RATE_LIMIT_PURGE_MAX_ROWS,
  resetRateLimits,
} from './rate-limit'

function pinRateLimitClock() {
  vi.useFakeTimers({ toFake: ['Date'] })
  // Pin the midpoint of the 60-second window.
  vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, 30))
}

describe('D1 rate limit (B-auth-harden go-silex/silex-boilerplate#61)', () => {
  afterEach(() => vi.useRealTimers())

  it('allows up to limit then 429 with retryAfterSeconds', async () => {
    pinRateLimitClock()

    const db = createMemoryD1()
    await assertRateLimit(db, 'k:a', 3, 60_000)
    await assertRateLimit(db, 'k:a', 3, 60_000)
    await assertRateLimit(db, 'k:a', 3, 60_000)
    await expect(assertRateLimit(db, 'k:a', 3, 60_000)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      details: { retryAfterSeconds: 30 },
    })
  })

  it('isolates keys', async () => {
    pinRateLimitClock()

    const db = createMemoryD1()
    for (let i = 0; i < 3; i++) await assertRateLimit(db, 'k:1', 3, 60_000)
    await expect(assertRateLimit(db, 'k:1', 3, 60_000)).rejects.toBeInstanceOf(AppError)
    await expect(assertRateLimit(db, 'k:2', 3, 60_000)).resolves.toBeUndefined()
  })

  it('resetRateLimits clears buckets', async () => {
    pinRateLimitClock()

    const db = createMemoryD1()
    for (let i = 0; i < 3; i++) await assertRateLimit(db, 'k:r', 3, 60_000)
    await resetRateLimits(db)
    await expect(assertRateLimit(db, 'k:r', 3, 60_000)).resolves.toBeUndefined()
  })

  it('concurrent awaits on same key do not under-count past limit', async () => {
    pinRateLimitClock()

    const db = createMemoryD1()
    const limit = 5
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => assertRateLimit(db, 'k:race', limit, 60_000)),
    )
    const ok = results.filter((r) => r.status === 'fulfilled').length
    const limited = results.filter(
      (r) =>
        r.status === 'rejected' && r.reason instanceof AppError && r.reason.code === 'RATE_LIMITED',
    ).length
    expect(ok).toBeLessThanOrEqual(limit)
    expect(ok + limited).toBe(20)
    expect(limited).toBeGreaterThan(0)
  })

  it('D1 failure fail-closes with INTERNAL_ERROR (no pass-through)', async () => {
    const db = createMemoryD1()
    const spy = vi.spyOn(db, 'insert').mockImplementation(() => {
      throw new Error('d1 down')
    })
    await expect(assertRateLimit(db, 'k:fail', 10, 60_000)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 500,
    })
    spy.mockRestore()
  })

  it('rejects invalid limit configuration', async () => {
    const db = createMemoryD1()
    await expect(assertRateLimit(db, 'k:bad', 0, 60_000)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    })
  })

  it('rejects a window above RATE_LIMIT_MAX_WINDOW_MS, which the purge age relies on', async () => {
    pinRateLimitClock()

    const db = createMemoryD1()
    await expect(
      assertRateLimit(db, 'k:long', 1, RATE_LIMIT_MAX_WINDOW_MS + 1),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500 })
    await expect(assertRateLimit(db, 'k:day', 1, RATE_LIMIT_MAX_WINDOW_MS)).resolves.toBeUndefined()
    expect((await db.select().from(rateLimitBuckets)).map((row) => row.bucketKey)).toEqual([
      'k:day',
    ])
  })

  it('purges a key never charged again once RATE_LIMIT_PURGE_AGE_MS has passed, never a live window', async () => {
    pinRateLimitClock()
    const db = createMemoryD1()
    // A third party's address typed once: its key is never charged again. A 24 h window starts
    // with it, and a row does not store its window length.
    await assertRateLimit(db, 'ba-auth-email:once', 20, 15 * 60_000)
    await assertRateLimit(db, 'k:old-day', 2, RATE_LIMIT_MAX_WINDOW_MS)
    const [windowStart] = new Set(
      (await db.select().from(rateLimitBuckets)).map((row) => row.windowStartMs),
    )
    const purgeAt = windowStart + RATE_LIMIT_PURGE_AGE_MS
    const keys = async () =>
      (await db.select().from(rateLimitBuckets)).map((row) => row.bucketKey).sort()

    vi.setSystemTime(purgeAt - 1)
    await expect(purgeExpiredRateLimits(db)).resolves.toEqual({ deleted: 0, capped: false })
    expect(await keys()).toEqual(['ba-auth-email:once', 'k:old-day'])

    vi.setSystemTime(purgeAt)
    await assertRateLimit(db, 'k:minute', 2, 60_000)
    await assertRateLimit(db, 'k:day', 2, RATE_LIMIT_MAX_WINDOW_MS)
    await expect(purgeExpiredRateLimits(db)).resolves.toEqual({ deleted: 2, capped: false })
    expect(await keys()).toEqual(['k:day', 'k:minute'])

    // Counts survive the purge: each live key's second charge passes, its third is limited.
    for (const [key, windowMs] of [
      ['k:minute', 60_000],
      ['k:day', RATE_LIMIT_MAX_WINDOW_MS],
    ] as const) {
      await expect(assertRateLimit(db, key, 2, windowMs)).resolves.toBeUndefined()
      await expect(assertRateLimit(db, key, 2, windowMs)).rejects.toMatchObject({
        code: 'RATE_LIMITED',
      })
    }
  })

  it('keeps a full window for a charge that read the clock before the window ended', async () => {
    pinRateLimitClock()
    const db = createMemoryD1()
    await assertRateLimit(db, 'k:day', 2, RATE_LIMIT_MAX_WINDOW_MS)
    const windowEnd =
      (await db.select().from(rateLimitBuckets))[0].windowStartMs + RATE_LIMIT_MAX_WINDOW_MS
    vi.setSystemTime(windowEnd - 1)
    await assertRateLimit(db, 'k:day', 2, RATE_LIMIT_MAX_WINDOW_MS)

    // The Cron runs as the window ends while a charge that read the clock 1 ms earlier is in flight.
    vi.setSystemTime(windowEnd + 30_000)
    await expect(purgeExpiredRateLimits(db)).resolves.toEqual({ deleted: 0, capped: false })
    vi.setSystemTime(windowEnd - 1)
    await expect(assertRateLimit(db, 'k:day', 2, RATE_LIMIT_MAX_WINDOW_MS)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    })
  })

  it('bounds one purge run and leaves the rest of the backlog to the next run', async () => {
    pinRateLimitClock()
    const db = createMemoryD1()
    const expiredStart = Date.now() - RATE_LIMIT_PURGE_AGE_MS
    await db.run(sql`
      INSERT INTO rate_limit_buckets (bucket_key, window_start_ms, count)
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${RATE_LIMIT_PURGE_MAX_ROWS + 50})
      SELECT 'k:' || i, ${expiredStart}, 1 FROM n`)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(purgeExpiredRateLimits(db)).resolves.toEqual({
      deleted: RATE_LIMIT_PURGE_MAX_ROWS,
      capped: true,
    })
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({
        level: 'warn',
        msg: 'rate_limit_purge_capped',
        deleted: RATE_LIMIT_PURGE_MAX_ROWS,
      }),
    )
    await expect(purgeExpiredRateLimits(db)).resolves.toEqual({ deleted: 50, capped: false })
    expect(await db.select().from(rateLimitBuckets)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('clientIp groups IPv6 by /64 and preserves IPv4 identity', () => {
    const from = (value: string | undefined) =>
      clientIp({ header: (name) => (name === 'cf-connecting-ip' ? value : undefined) })
    const prefix = from('2001:db8:abcd:12::1')
    expect(prefix).not.toBeNull()
    expect(from(' 2001:0DB8:ABCD:0012:0000:0000:0000:0002 ')).toBe(prefix)
    expect(from('2001:db8:abcd:13::1')).not.toBe(prefix)
    expect(from('203.0.113.9')).toBe('203.0.113.9')
    expect(from('::ffff:203.0.113.9')).toBe('203.0.113.9')
    expect(from('::FFFF:cb00:7109')).toBe('203.0.113.9')
    expect(from('::ffff:203.0.113.10')).toBe('203.0.113.10')
  })

  it('clientIp rejects absent and malformed addresses, never trusting forwarded headers', () => {
    const from = (value: string | undefined) =>
      clientIp({ header: (name) => (name === 'cf-connecting-ip' ? value : undefined) })
    for (const value of [
      undefined,
      '   ',
      'sub:victim-user-id',
      '1'.repeat(46),
      '999.1.2.3',
      '2001:db8:::1',
      '2001:db8::1, 2001:db8::2',
      '[2001:db8::1]',
    ]) {
      expect(from(value)).toBeNull()
    }
    expect(
      clientIp({ header: (name) => (name === 'x-forwarded-for' ? '203.0.113.9' : undefined) }),
    ).toBeNull()
  })
})
