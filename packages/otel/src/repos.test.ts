import { encodeListCursor } from '@kit/core'
import { describe, expect, it } from 'vitest'
import {
  createOtelTestDb,
  logsRequest,
  metricsRequest,
  nanos,
  ORG_A,
  ORG_B,
  str,
} from './otel.fixture'
import { parseOtlpMetricsRequest } from './otlp-metrics'
import { parseOtlpLogsRequest } from './otlp-parser'
import {
  authenticateOtelIngestKey,
  createOtelIngestKey,
  getOtelOrgSettings,
  getOtelSummary,
  insertOtelEvents,
  insertOtelMetrics,
  listOtelEvents,
  listOtelIngestKeys,
  purgeExpiredTelemetry,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'
import type { OtlpKeyValueInput } from './sanitize'

const T0 = Date.UTC(2026, 11, 10, 10, 0, 0)
const DAY = 86_400_000

describe('@kit/otel ingest keys and settings', () => {
  it('authenticates active-org keys with rotation overlap, throttled use and scoped revocation', async () => {
    const d1 = await createOtelTestDb({
      [ORG_A]: 'active',
      [ORG_B]: 'active',
      'org-s': 'suspended',
    })
    const k1 = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'primary', nowMs: T0 })
    const k2 = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'rotation', nowMs: T0 + 1 })
    const kB = await createOtelIngestKey(d1, { orgId: ORG_B, name: 'other', nowMs: T0 + 2 })
    const kS = await createOtelIngestKey(d1, { orgId: 'org-s', name: 'suspended', nowMs: T0 })
    const kGhost = await createOtelIngestKey(d1, { orgId: 'org-ghost', name: 'no org', nowMs: T0 })

    const lastUsed = async () =>
      (await listOtelIngestKeys(d1, ORG_A)).find((k) => k.id === k1.key.id)?.lastUsedAt
    expect(await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 5000)).toEqual({
      keyId: k1.key.id,
      orgId: ORG_A,
    })
    expect((await authenticateOtelIngestKey(d1, k2.plaintextKey, T0 + 5000))?.orgId).toBe(ORG_A)
    expect(await lastUsed()).toBe(T0 + 5000)
    await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 10_000)
    expect(await lastUsed()).toBe(T0 + 5000)
    await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 70_000)
    expect(await lastUsed()).toBe(T0 + 70_000)

    expect(await authenticateOtelIngestKey(d1, kS.plaintextKey, T0)).toBeNull()
    expect(await authenticateOtelIngestKey(d1, kGhost.plaintextKey, T0)).toBeNull()
    expect(await authenticateOtelIngestKey(d1, `sk_${'a'.repeat(48)}`, T0)).toBeNull()

    expect(await revokeOtelIngestKey(d1, { orgId: ORG_A, keyId: kB.key.id })).toBe(false)
    expect((await authenticateOtelIngestKey(d1, kB.plaintextKey, T0))?.orgId).toBe(ORG_B)
    expect(await revokeOtelIngestKey(d1, { orgId: ORG_A, keyId: k1.key.id })).toBe(true)
    expect(await authenticateOtelIngestKey(d1, k1.plaintextKey, T0 + 200_000)).toBeNull()
    expect((await authenticateOtelIngestKey(d1, k2.plaintextKey, T0))?.orgId).toBe(ORG_A)
  })

  it('applies partial settings updates without overwriting fields the caller omitted', async () => {
    const d1 = await createOtelTestDb()
    expect(await getOtelOrgSettings(d1, ORG_A)).toEqual({
      orgId: ORG_A,
      captureContent: false,
      retentionDays: 90,
      updatedAt: 0,
    })
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent: true, nowMs: T0 })
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent: false, nowMs: T0 + 1 })
    const retentionOnly = await upsertOtelOrgSettings(d1, {
      orgId: ORG_A,
      retentionDays: 30,
      nowMs: T0 + 2,
    })
    expect(retentionOnly).toEqual({
      orgId: ORG_A,
      captureContent: false,
      retentionDays: 30,
      updatedAt: T0 + 2,
    })
    expect(await getOtelOrgSettings(d1, ORG_A)).toEqual(retentionOnly)
    for (const retentionDays of [0, 3651, 1.5]) {
      await expect(upsertOtelOrgSettings(d1, { orgId: ORG_A, retentionDays })).rejects.toThrow(
        /retentionDays/,
      )
    }
  })
})

describe('@kit/otel telemetry storage and queries', () => {
  const log = (idx: number, skill: string, extra: OtlpKeyValueInput[] = []) => ({
    timeUnixNano: nanos(T0 + idx * 60_000),
    attributes: [
      str('event.name', 'tool_result'),
      str('user.email', idx % 2 === 0 ? 'alice@test' : 'bob@test'),
      str('session.id', `sess-${idx % 3}`),
      str('tool_name', idx % 4 === 0 ? 'Bash' : 'Skill'),
      str('tool_parameters.skill_name', skill),
      { key: 'duration_ms', value: { intValue: 100 + idx * 10 } },
      { key: 'cost_usd', value: { doubleValue: 0.01 } },
      { key: 'input_tokens', value: { intValue: 500 } },
      ...extra,
    ],
  })

  it('stores atomically per key, isolates orgs, paginates, summarizes and purges in bounds', async () => {
    const d1 = await createOtelTestDb()
    const keyA = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'a', nowMs: T0 })
    const keyB = await createOtelIngestKey(d1, { orgId: ORG_B, name: 'b', nowMs: T0 })
    const authA = { keyId: keyA.key.id, orgId: ORG_A }
    const records = [
      log(0, 'brief'),
      log(1, 'brief', [str('success', 'false'), str('error_type', 'tool_error')]),
      log(2, 'upload'),
      log(3, 'brief', [str('error', 'overloaded')]),
      log(4, 'upload'),
      log(5, 'cr'),
    ]
    const parsedA = parseOtlpLogsRequest(logsRequest(records), {
      orgId: ORG_A,
      receivedAt: T0,
      captureContent: false,
    })
    expect(await insertOtelEvents(d1, authA, parsedA.events)).toBe(6)
    expect(await insertOtelEvents(d1, authA, [])).toBe(0)
    // The tenant comes from the key, never from the rows.
    const copyForB = parsedA.events
      .slice(0, 1)
      .map((e) => ({ ...e, id: `ev_${crypto.randomUUID()}` }))
    expect(await insertOtelEvents(d1, { keyId: keyB.key.id, orgId: ORG_B }, copyForB)).toBe(1)

    const pages = []
    let cursor: string | undefined
    do {
      const page = await listOtelEvents(d1, { orgId: ORG_A, limit: 4, cursor })
      pages.push(page.items)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(pages.map((p) => p.length)).toEqual([4, 2])
    expect(new Set(pages.flat().map((e) => e.id)).size).toBe(6)
    expect((await listOtelEvents(d1, { orgId: ORG_B })).items).toHaveLength(1)

    const summary = await getOtelSummary(d1, { orgId: ORG_A, fromMs: T0 - 1, toMs: T0 + DAY })
    expect(summary.totals).toMatchObject({ events: 6, errors: 2, users: 2, sessions: 3 })
    expect(summary.totals.costUsd).toBeCloseTo(0.06)
    expect(summary.topSkills[0]).toMatchObject({ name: 'brief', count: 3, errorCount: 2 })
    expect(summary.topTools).toEqual([
      { toolName: 'Skill', count: 4, errorCount: 2, avgDurationMs: 128 },
      { toolName: 'Bash', count: 2, errorCount: 0, avgDurationMs: 120 },
    ])
    expect(summary.daily).toEqual([
      expect.objectContaining({ day: '2026-12-10', eventCount: 6, errorCount: 2 }),
    ])

    const metrics = parseOtlpMetricsRequest(
      metricsRequest([{ name: 'tokens', sum: { dataPoints: [{ asInt: 1 }, { asInt: 2 }] } }]),
      { orgId: ORG_A, receivedAt: T0 + DAY, captureContent: false },
    ).metrics
    expect(await insertOtelMetrics(d1, authA, metrics)).toBe(2)

    await upsertOtelOrgSettings(d1, { orgId: ORG_A, retentionDays: 1, nowMs: T0 })
    // Events were received at T0, metrics at T0 + 1 day: the cutoff is strict.
    expect(await purgeExpiredTelemetry(d1, { orgId: ORG_A, nowMs: T0 + DAY, limit: 4 })).toEqual({
      deletedEvents: 0,
      deletedMetrics: 0,
      hasMore: false,
    })
    expect(
      await purgeExpiredTelemetry(d1, { orgId: ORG_A, nowMs: T0 + DAY + 1, limit: 4 }),
    ).toEqual({
      deletedEvents: 4,
      deletedMetrics: 0,
      hasMore: true,
    })
    // Global purge applies each org's own retention: org-b keeps the 90-day default.
    expect(await purgeExpiredTelemetry(d1, { nowMs: T0 + 2 * DAY + 1 })).toEqual({
      deletedEvents: 2,
      deletedMetrics: 2,
      hasMore: false,
    })
    expect((await listOtelEvents(d1, { orgId: ORG_B })).items).toHaveLength(1)
  })

  it('stores nothing once the key is revoked, and pages through equal timestamps', async () => {
    const d1 = await createOtelTestDb()
    const key = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'a', nowMs: T0 })
    const auth = { keyId: key.key.id, orgId: ORG_A }
    const sameTime = { timeUnixNano: nanos(T0), attributes: [str('event.name', 'tick')] }
    const { events } = parseOtlpLogsRequest(logsRequest([sameTime, sameTime, sameTime]), {
      orgId: ORG_A,
      receivedAt: T0,
      captureContent: false,
    })
    expect(await insertOtelEvents(d1, auth, events)).toBe(3)

    const seen: string[] = []
    let cursor: string | undefined
    do {
      const page = await listOtelEvents(d1, { orgId: ORG_A, limit: 1, cursor })
      seen.push(...page.items.map((e) => e.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(new Set(seen).size).toBe(3)

    await revokeOtelIngestKey(d1, { orgId: ORG_A, keyId: key.key.id })
    expect(
      await insertOtelEvents(
        d1,
        auth,
        events.map((e) => ({ ...e, id: `${e.id}0` })),
      ),
    ).toBe(0)
    expect((await listOtelEvents(d1, { orgId: ORG_A })).items).toHaveLength(3)

    for (const bad of [
      'not-valid!',
      encodeListCursor({ ts: 'bad', id: 123 }),
      encodeListCursor({ ts: T0, id: 'mt_00000000-0000-0000-0000-000000000000' }),
      encodeListCursor({ ts: T0, id: seen[0] ?? '', extra: 1 }),
    ]) {
      await expect(listOtelEvents(d1, { orgId: ORG_A, cursor: bad })).rejects.toThrow(
        /Invalid cursor/,
      )
    }
  })
})
