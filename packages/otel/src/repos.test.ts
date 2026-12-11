import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { parseOtlpLogsRequest, parseOtlpMetricsRequest } from './otlp-parser'
import {
  authenticateOtelIngestKey,
  createOtelIngestKey,
  getOtelOrgSettings,
  getOtelSummary,
  insertOtelEvents,
  insertOtelMetrics,
  listOtelEvents,
  listOtelIngestKeys,
  listOtelMetrics,
  purgeExpiredTelemetry,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'

const T0 = Date.UTC(2026, 11, 10, 10, 0, 0)

describe('@kit/otel repositories (D1 / SQLite)', () => {
  it('manages org-scoped ingest keys with rotation overlap, revocation, and cross-org isolation', async () => {
    const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)

    const k1 = await createOtelIngestKey(d1, {
      orgId: 'org-a',
      name: 'Workstations primary',
      createdByUserId: 'user-1',
      nowMs: T0,
    })
    const k2 = await createOtelIngestKey(d1, {
      orgId: 'org-a',
      name: 'Workstations rotation',
      nowMs: T0 + 1000,
    })
    const kB = await createOtelIngestKey(d1, {
      orgId: 'org-b',
      name: 'Other org key',
      nowMs: T0 + 2000,
    })

    // Both keys for org-a authenticate simultaneously during rotation
    expect(await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 5000)).toEqual({
      keyId: k1.key.id,
      orgId: 'org-a',
    })
    expect(await authenticateOtelIngestKey(d1, k2.plaintextKey, T0 + 5000)).toEqual({
      keyId: k2.key.id,
      orgId: 'org-a',
    })

    // last_used_at updates and throttles within 60s
    const afterFirstUse = await listOtelIngestKeys(d1, 'org-a')
    expect(afterFirstUse).toHaveLength(2)
    expect(afterFirstUse.find((k) => k.id === k1.key.id)?.lastUsedAt).toBe(T0 + 5000)

    await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 10_000)
    const afterThrottledUse = await listOtelIngestKeys(d1, 'org-a')
    expect(afterThrottledUse.find((k) => k.id === k1.key.id)?.lastUsedAt).toBe(T0 + 5000)

    await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 70_000)
    const afterFreshUse = await listOtelIngestKeys(d1, 'org-a')
    expect(afterFreshUse.find((k) => k.id === k1.key.id)?.lastUsedAt).toBe(T0 + 70_000)

    // Cross-org revocation is refused cleanly
    expect(
      await revokeOtelIngestKey(d1, { orgId: 'org-a', keyId: kB.key.id, nowMs: T0 + 80_000 }),
    ).toBe(false)
    expect((await authenticateOtelIngestKey(d1, kB.plaintextKey, T0 + 81_000))?.orgId).toBe('org-b')

    // Same-org revocation immediately invalidates the key
    expect(
      await revokeOtelIngestKey(d1, { orgId: 'org-a', keyId: k1.key.id, nowMs: T0 + 80_000 }),
    ).toBe(true)
    expect(await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 81_000)).toBeNull()
    expect((await authenticateOtelIngestKey(d1, k2.plaintextKey, T0 + 81_000))?.orgId).toBe('org-a')

    // @kit/auth sk_ key is never accepted
    expect(await authenticateOtelIngestKey(d1, `sk_${'a'.repeat(48)}`, T0 + 82_000)).toBeNull()
  })

  it('stores and validates per-org privacy and retention settings', async () => {
    const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)

    const defaults = await getOtelOrgSettings(d1, 'org-a')
    expect(defaults).toEqual({
      orgId: 'org-a',
      captureContent: false,
      retentionDays: 90,
      updatedAt: 0,
    })

    const updated = await upsertOtelOrgSettings(d1, {
      orgId: 'org-a',
      captureContent: true,
      retentionDays: 30,
      nowMs: T0,
    })
    expect(updated).toEqual({
      orgId: 'org-a',
      captureContent: true,
      retentionDays: 30,
      updatedAt: T0,
    })
    expect(await getOtelOrgSettings(d1, 'org-a')).toEqual(updated)

    await expect(upsertOtelOrgSettings(d1, { orgId: 'org-a', retentionDays: 0 })).rejects.toThrow(
      /retentionDays/,
    )
    await expect(
      upsertOtelOrgSettings(d1, { orgId: 'org-a', retentionDays: 5000 }),
    ).rejects.toThrow(/retentionDays/)
  })

  it('chunks large D1 inserts, isolates orgs, paginates with cursors, summarizes, and purges', async () => {
    const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished, {
      onBind: (count) => expect(count).toBeLessThanOrEqual(100),
    })

    const makeLog = (idx: number, skill: string, err = false) => ({
      timeUnixNano: String(BigInt(T0 + idx * 60_000) * 1_000_000n),
      attributes: [
        { key: 'event.name', value: { stringValue: 'tool_result' } },
        { key: 'user.email', value: { stringValue: idx % 2 === 0 ? 'alice@test' : 'bob@test' } },
        { key: 'session.id', value: { stringValue: `sess-${idx % 3}` } },
        { key: 'tool_name', value: { stringValue: 'Skill' } },
        { key: 'tool_parameters.skill_name', value: { stringValue: skill } },
        { key: 'success', value: { boolValue: !err } },
        { key: 'duration_ms', value: { intValue: 100 + idx * 10 } },
        { key: 'cost_usd', value: { doubleValue: 0.01 } },
        { key: 'input_tokens', value: { intValue: 500 } },
        { key: 'output_tokens', value: { intValue: 100 } },
        ...(err ? [{ key: 'error_type', value: { stringValue: 'tool_error' } }] : []),
      ],
    })

    // 8 events > EVENTS_INSERT_CHUNK (3) to exercise multi-chunk inserts
    const orgAParsed = parseOtlpLogsRequest(
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  makeLog(0, 'brief'),
                  makeLog(1, 'brief', true),
                  makeLog(2, 'upload-creas'),
                  makeLog(3, 'brief'),
                  makeLog(4, 'upload-creas'),
                  makeLog(5, 'brief'),
                  makeLog(6, 'cr'),
                  makeLog(7, 'brief'),
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: T0, captureContent: false },
    )
    const orgBParsed = parseOtlpLogsRequest(
      {
        resourceLogs: [{ scopeLogs: [{ logRecords: [makeLog(0, 'secret-org-b-skill')] }] }],
      },
      { orgId: 'org-b', receivedAt: T0, captureContent: false },
    )

    expect(await insertOtelEvents(d1, orgAParsed.events)).toBe(8)
    expect(await insertOtelEvents(d1, orgBParsed.events)).toBe(1)

    // Cursor pagination over org-a never leaks org-b
    const page1 = await listOtelEvents(d1, { orgId: 'org-a', limit: 3 })
    expect(page1.items).toHaveLength(3)
    expect(page1.nextCursor).toBeTruthy()
    expect(page1.items.every((e) => e.orgId === 'org-a')).toBe(true)

    const page2 = await listOtelEvents(d1, {
      orgId: 'org-a',
      limit: 3,
      cursor: page1.nextCursor ?? undefined,
    })
    expect(page2.items).toHaveLength(3)
    const page3 = await listOtelEvents(d1, {
      orgId: 'org-a',
      limit: 3,
      cursor: page2.nextCursor ?? undefined,
    })
    expect(page3.items).toHaveLength(2)
    expect(page3.nextCursor).toBeNull()

    const allIds = new Set([
      ...page1.items.map((e) => e.id),
      ...page2.items.map((e) => e.id),
      ...page3.items.map((e) => e.id),
    ])
    expect(allIds.size).toBe(8)

    // Filter by skill & success
    const failedBriefs = await listOtelEvents(d1, {
      orgId: 'org-a',
      skillName: 'brief',
      success: false,
    })
    expect(failedBriefs.items).toHaveLength(1)
    expect(failedBriefs.items[0]?.errorType).toBe('tool_error')

    // Invalid cursor fails cleanly
    await expect(listOtelEvents(d1, { orgId: 'org-a', cursor: 'not-valid!' })).rejects.toThrow(
      /Invalid cursor/,
    )

    // Summary aggregation isolates org-a from org-b
    const summary = await getOtelSummary(d1, {
      orgId: 'org-a',
      fromMs: T0 - 1000,
      toMs: T0 + 10_000_000,
    })
    expect(summary.totals.events).toBe(8)
    expect(summary.totals.errors).toBe(1)
    expect(summary.totals.users).toBe(2)
    expect(summary.totals.sessions).toBe(3)
    expect(summary.totals.costUsd).toBeCloseTo(0.08)
    expect(summary.topSkills[0]?.name).toBe('brief')
    expect(summary.topSkills[0]?.count).toBe(5)
    expect(summary.topSkills[0]?.errorCount).toBe(1)
    expect(summary.topSkills.some((s) => s.name === 'secret-org-b-skill')).toBe(false)
    expect(summary.daily).toHaveLength(1)
    expect(summary.daily[0]?.day).toBe('2026-12-10')

    // Metrics chunked insert (9 points > METRICS_INSERT_CHUNK = 7) & list
    const mParsed = parseOtlpMetricsRequest(
      {
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'claude_code.token.usage',
                    sum: {
                      dataPoints: Array.from({ length: 9 }, (_, i) => ({
                        timeUnixNano: String(BigInt(T0 + i * 1000) * 1_000_000n),
                        asInt: 100 + i,
                      })),
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: T0, captureContent: false },
    )
    expect(await insertOtelMetrics(d1, mParsed.metrics)).toBe(9)
    const mPage1 = await listOtelMetrics(d1, { orgId: 'org-a', limit: 5 })
    expect(mPage1.items).toHaveLength(5)
    expect(mPage1.nextCursor).toBeTruthy()
    const mPage2 = await listOtelMetrics(d1, {
      orgId: 'org-a',
      limit: 5,
      cursor: mPage1.nextCursor ?? undefined,
    })
    expect(mPage2.items).toHaveLength(4)
    expect(mPage2.nextCursor).toBeNull()

    // Retention purge deletes expired rows only for org-a, leaving org-b untouched
    await upsertOtelOrgSettings(d1, { orgId: 'org-a', retentionDays: 7, nowMs: T0 })
    const purged = await purgeExpiredTelemetry(d1, {
      orgId: 'org-a',
      nowMs: T0 + 8 * 86_400_000,
    })
    expect(purged).toEqual({ deletedEvents: 8, deletedMetrics: 9 })

    const orgBStillThere = await listOtelEvents(d1, { orgId: 'org-b' })
    expect(orgBStillThere.items).toHaveLength(1)
  })
})
