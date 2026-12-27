import { type SQL, sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { otelEvents, otelIngestKeys, otelMetrics } from './drizzle-schema'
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
  createOtelIngestKey,
  insertOtelEvents,
  insertOtelMetrics,
  purgeExpiredMetricLosses,
  purgeExpiredTelemetry,
  purgeExpiredTraces,
  upsertOtelOrgSettings,
} from './repos'
import { runBatch } from './repos/d1-batch'
import { earlyEventPurge, purgeScope, purgeStatement } from './repos/purge'

const NOW = Date.UTC(2026, 11, 10, 10, 0, 0)
const DAY = 86_400_000

/** A Product-owned relation: `consumed` names events whose raw row is no longer needed. */
const CONSUMED = sql`SELECT c.org_id, c.event_id, c.days AS retention_days FROM consumed AS c`

type Evidence = { org?: string; event: string; days?: number }

async function setup() {
  const d1 = await createOtelTestDb()
  const run = (statement: SQL) => runBatch(d1, [statement])
  await run(sql`CREATE TABLE consumed (org_id TEXT, event_id TEXT, days INTEGER)`)
  await run(sql`CREATE TABLE no_org (event_id TEXT)`)
  const keyIds = new Map<string, string>()
  for (const orgId of [ORG_A, ORG_B]) {
    const { key } = await createOtelIngestKey(d1, { orgId, name: 'k', nowMs: 0 })
    keyIds.set(orgId, key.id)
  }
  return {
    d1,
    run,
    /** Store events by id, received (and by default observed) at the given times. */
    async events(orgId: string, receivedAt: Record<string, number>, observedAt?: number) {
      const auth = { keyId: keyIds.get(orgId) ?? '', orgId }
      for (const [id, at] of Object.entries(receivedAt)) {
        const { events } = parseOtlpLogsRequest(
          logsRequest([
            { timeUnixNano: nanos(observedAt ?? at), attributes: [str('event.name', 'tick')] },
          ]),
          { orgId, receivedAt: at, captureContent: false },
        )
        const rows = events.map((event) => ({ ...event, id }))
        expect(await insertOtelEvents(d1, auth, rows)).toBe(1)
      }
    },
    /** Store one metric point and return its id. */
    async metric(orgId: string, receivedAt: number) {
      const { metrics } = parseOtlpMetricsRequest(
        metricsRequest([{ name: 'tokens', sum: { dataPoints: [{ asInt: 1 }] } }]),
        { orgId, receivedAt, captureContent: false },
      )
      const auth = { keyId: keyIds.get(orgId) ?? '', orgId }
      expect(await insertOtelMetrics(d1, auth, metrics)).toBe(1)
      return metrics[0]?.id ?? ''
    },
    async consume(...rows: Evidence[]) {
      for (const { org = ORG_A, event, days = 1 } of rows) {
        await run(sql`INSERT INTO consumed VALUES (${org}, ${event}, ${days})`)
      }
    },
    async ids(table: typeof otelEvents | typeof otelMetrics = otelEvents) {
      const [result] = await run(sql`SELECT id FROM ${table} ORDER BY id`)
      return (result?.results ?? []).map((row) => String(row.id))
    },
  }
}

describe('purgeExpiredTelemetry earlyEvents', () => {
  it('changes nothing when omitted or when the relation is empty', async () => {
    const { d1, events, consume, ids } = await setup()
    await events(ORG_A, { old: NOW - 91 * DAY, recent: NOW - 5 * DAY })
    await consume({ event: 'recent' })
    const kept = { deletedEvents: 0, deletedMetrics: 0, hasMore: false }

    expect(await purgeExpiredTelemetry(d1, { nowMs: NOW })).toEqual({ ...kept, deletedEvents: 1 })
    expect(
      await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents: sql`${CONSUMED} WHERE 0` }),
    ).toEqual(kept)
    expect(await ids()).toEqual(['recent'])
  })

  it('expires only events matched on both Organization and id, in the purge scope', async () => {
    const { d1, events, consume, ids } = await setup()
    const at = NOW - 5 * DAY
    await events(ORG_A, { a1: at, a2: at, a3: at })
    await events(ORG_B, { b1: at, b2: at })
    await consume(
      { event: 'a1' },
      { org: ORG_B, event: 'a2' },
      { org: ORG_A, event: 'b2' },
      { org: ORG_B, event: 'b1' },
      { event: 'missing' },
    )

    const explicit = { orgId: ORG_A, nowMs: NOW, earlyEvents: CONSUMED }
    expect((await purgeExpiredTelemetry(d1, explicit)).deletedEvents).toBe(1)
    expect(await ids()).toEqual(['a2', 'a3', 'b1', 'b2'])
    const global = { nowMs: NOW, earlyEvents: CONSUMED }
    expect((await purgeExpiredTelemetry(d1, global)).deletedEvents).toBe(1)
    expect(await ids()).toEqual(['a2', 'a3', 'b2'])
  })

  it('leaves an Organization without an ingest key out of the global scope', async () => {
    const { d1, run, events, consume, ids } = await setup()
    await events(ORG_B, { b1: NOW - 5 * DAY })
    await consume({ org: ORG_B, event: 'b1' })
    await run(sql`DELETE FROM ${otelIngestKeys} WHERE org_id = ${ORG_B}`)

    await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents: CONSUMED })
    expect(await ids()).toEqual(['b1'])
  })

  it('ignores a projected collation or numeric affinity when matching', async () => {
    const { d1, events, consume, ids } = await setup()
    await events(ORG_A, { '0123': NOW - 5 * DAY, abc: NOW - 5 * DAY })
    await consume({ event: 'ABC' }, { org: 'ORG-A', event: 'abc' })
    const evidence: SQL[] = [
      sql`SELECT c.org_id COLLATE NOCASE AS org_id, c.event_id COLLATE NOCASE AS event_id,
        c.days AS retention_days FROM consumed AS c`,
      sql`SELECT ${ORG_A} AS org_id, 'ABC' COLLATE NOCASE AS event_id, 1 AS retention_days`,
      sql`SELECT 'ORG-A' COLLATE NOCASE AS org_id, 'abc' AS event_id, 1 AS retention_days`,
      sql`SELECT 'org-a  ' COLLATE RTRIM AS org_id, 'abc' AS event_id, 1 AS retention_days`,
      sql`SELECT ${ORG_A} AS org_id, CAST(123 AS INTEGER) AS event_id, 1 AS retention_days`,
      sql`SELECT ${ORG_A} AS org_id, CAST('abc' AS BLOB) AS event_id, 1 AS retention_days`,
      sql`SELECT ${ORG_A} AS org_id, NULL AS event_id, 1 AS retention_days`,
    ]
    for (const earlyEvents of evidence) {
      await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents })
    }
    expect(await ids()).toEqual(['0123', 'abc'])
  })

  it('accepts only whole numbers of days within the retention range', async () => {
    const { d1, events, ids } = await setup()
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, retentionDays: 3650, nowMs: 0 })
    await events(ORG_A, { e1: NOW - 3650 * DAY })
    const purgeWith = (days: SQL) =>
      purgeExpiredTelemetry(d1, {
        nowMs: NOW,
        earlyEvents: sql`SELECT ${ORG_A} AS org_id, 'e1' AS event_id, ${days} AS retention_days`,
      })

    const invalid = [
      sql`0`,
      sql`-1`,
      sql`1.5`,
      sql`3651`,
      sql`1e999`,
      sql`NULL`,
      sql`'1'`,
      sql`x'31'`,
      sql`'abc'`,
    ]
    for (const days of invalid) expect((await purgeWith(days)).deletedEvents).toBe(0)
    expect(await ids()).toEqual(['e1'])
    // 3650 days old is the strict boundary of the longest duration; a bound number is a REAL.
    expect((await purgeWith(sql`${3650}`)).deletedEvents).toBe(0)
    expect((await purgeWith(sql`${3649}`)).deletedEvents).toBe(1)
  })

  it('applies the duration it validated when the relation is not deterministic', async () => {
    const { d1, events, consume, ids } = await setup()
    await events(ORG_A, { e1: NOW - 1.75 * DAY })
    await consume({ event: 'e1' })
    // 1.5 days is invalid and 2 days have not elapsed: neither draw may delete the event.
    const earlyEvents = sql`SELECT c.org_id, c.event_id,
      CASE WHEN random() & 1 THEN 1.5 ELSE 2 END AS retention_days FROM consumed AS c`
    for (let call = 0; call < 100; call++) {
      await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents })
    }
    expect(await ids()).toEqual(['e1'])
  })

  it('measures age from receipt, strictly', async () => {
    const { d1, events, consume, ids } = await setup()
    await events(ORG_A, { boundary: NOW - DAY, past: NOW - DAY - 1 })
    await events(ORG_A, { late: NOW - 1 }, NOW - 60 * DAY)
    await consume({ event: 'boundary' }, { event: 'past' }, { event: 'late' })

    await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents: CONSUMED })
    expect(await ids()).toEqual(['boundary', 'late'])
  })

  it('never delays ordinary expiry', async () => {
    const { d1, events, consume, ids } = await setup()
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, retentionDays: 2, nowMs: 0 })
    await events(ORG_A, { long: NOW - 3 * DAY, invalid: NOW - 3 * DAY, fresh: NOW - DAY })
    await consume({ event: 'long', days: 3000 }, { event: 'invalid', days: 0 })

    const result = await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents: CONSUMED })
    expect(result.deletedEvents).toBe(2)
    expect(await ids()).toEqual(['fresh'])
  })

  it('reads the evidence as it stands at the purge', async () => {
    const { d1, run, events, consume, ids } = await setup()
    const at = NOW - 5 * DAY
    await events(ORG_A, { revoked: at, stale: at, valid: at })
    await consume({ event: 'revoked' }, { event: 'stale' }, { event: 'valid' })
    const earlyEvents = sql`${CONSUMED} WHERE c.event_id <> ${'stale'}`
    await run(sql`DELETE FROM consumed WHERE event_id = 'revoked'`)

    await purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents })
    expect(await ids()).toEqual(['revoked', 'stale'])
  })

  it('counts an event once and progresses past protected rows, batch by batch', async () => {
    const { d1, events, consume, ids } = await setup()
    const at = NOW - 5 * DAY
    // Protected rows are the oldest unexpired ones, and outnumber the limit.
    await events(ORG_A, { p1: at - 3, p2: at - 2, p3: at - 1 })
    await events(ORG_A, { e1: at, e2: at, e3: at, both: NOW - 91 * DAY, old: NOW - 91 * DAY })
    await consume(
      { event: 'both' },
      { event: 'e1' },
      { event: 'e1' },
      { event: 'e1', days: 2 },
      { event: 'e2' },
      { event: 'e3' },
    )

    const input = { nowMs: NOW, limit: 2, earlyEvents: CONSUMED }
    const batches: [number, boolean][] = []
    for (let more = true; more; ) {
      const result = await purgeExpiredTelemetry(d1, input)
      batches.push([result.deletedEvents, result.hasMore])
      more = result.hasMore
    }
    expect(batches).toEqual([
      [2, true],
      [2, true],
      [1, false],
    ])
    expect(await ids()).toEqual(['p1', 'p2', 'p3'])
  })

  it('does not let duplicates or overlap with ordinary expiry use up the limit', async () => {
    const { d1, events, consume, ids } = await setup()
    const at = NOW - 5 * DAY
    const input = { nowMs: NOW, limit: 2, earlyEvents: CONSUMED }
    await events(ORG_A, { e1: at, e2: at })
    await consume({ event: 'e1' }, { event: 'e1' }, { event: 'e1' }, { event: 'e2' })
    expect((await purgeExpiredTelemetry(d1, input)).deletedEvents).toBe(2)

    await events(ORG_A, { both: NOW - 91 * DAY, e3: at })
    await consume({ event: 'both' }, { event: 'e3' })
    expect((await purgeExpiredTelemetry(d1, input)).deletedEvents).toBe(2)
    expect(await ids()).toEqual([])
  })

  it('never applies to metrics, spans or loss markers', async () => {
    const { d1, run, events, metric, consume, ids } = await setup()
    const at = NOW - 5 * DAY
    await events(ORG_A, { e1: at })
    const metricId = await metric(ORG_A, at)
    await run(sql`INSERT INTO otel_spans (id, org_id, trace_id, span_id, start_time_us, end_time_us,
        received_at, kind, status_code, operation_category)
      VALUES ('s1', ${ORG_A}, ${'a'.repeat(32)}, ${'b'.repeat(16)}, 1, 2, ${at}, 'server', 'ok',
        'http')`)
    await run(sql`INSERT INTO otel_metric_losses (org_id, service_name, environment, metric_name,
        bucket_start, first_at, last_at, rejected_points, received_at)
      VALUES (${ORG_A}, 'svc', 'test', 'tokens', 0, 0, 0, 1, ${at})`)
    await consume({ event: 'e1' }, { event: metricId }, { event: 's1' })

    const input = { nowMs: NOW, earlyEvents: CONSUMED }
    expect(await purgeExpiredTelemetry(d1, input)).toEqual({
      deletedEvents: 1,
      deletedMetrics: 0,
      hasMore: false,
    })
    // A widened object still gets no early expiry from the other purges.
    expect((await purgeExpiredTraces(d1, input)).deletedSpans).toBe(0)
    expect((await purgeExpiredMetricLosses(d1, input)).deletedLosses).toBe(0)
    expect(await ids(otelMetrics)).toEqual([metricId])
  })

  it('deletes nothing when a later statement of the batch fails', async () => {
    const { d1, run, events, metric, consume, ids } = await setup()
    await events(ORG_A, { early: NOW - 5 * DAY, old: NOW - 91 * DAY })
    await metric(ORG_A, NOW - 91 * DAY)
    await consume({ event: 'early' })
    await run(sql`CREATE TRIGGER refuse BEFORE DELETE ON otel_metrics
      BEGIN SELECT RAISE(ABORT, 'refused'); END`)

    const purge = purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents: CONSUMED })
    await expect(purge).rejects.toThrow()
    expect(await ids()).toEqual(['early', 'old'])
  })

  it('fails without deleting when the relation lacks a column or is malformed', async () => {
    const { d1, run, events, ids } = await setup()
    await events(ORG_A, { e1: NOW - 5 * DAY, old: NOW - 91 * DAY })
    await run(sql`INSERT INTO no_org VALUES ('e1')`)
    const broken: SQL[] = [
      // `org_id`, then every column, would otherwise name the row being deleted.
      sql`SELECT org_id, event_id, 1 AS retention_days FROM no_org`,
      sql`SELECT otel_events.org_id AS org_id, otel_events.id AS event_id, 1 AS retention_days`,
      sql`SELECT event_id, 1 AS retention_days FROM no_org`,
      sql`SELECT * FROM absent`,
      sql`${CONSUMED} WHERE ${sql.identifier('consumed_at')} IS NOT NULL`,
    ]
    // D1 reads these quoted names as strings, so they are refused before reaching it.
    for (const name of [sql.raw('"consumed_at"'), sql.raw('"org_id"')]) {
      const earlyEvents = sql`${CONSUMED} WHERE ${name} IS NOT NULL`
      await expect(purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents })).rejects.toThrow(
        /double quotes/,
      )
    }
    for (const earlyEvents of broken) {
      await expect(purgeExpiredTelemetry(d1, { nowMs: NOW, earlyEvents })).rejects.toThrow()
    }
    expect(await ids()).toEqual(['e1', 'old'])
  })

  it('starts from sparse evidence and looks events up by index', async () => {
    const { run, consume } = await setup()
    await consume({ event: 'e1' })
    const { orgScope, nowMs, limit } = purgeScope({ nowMs: NOW })
    const planOf = async (statement: SQL) => {
      const [plan] = await run(sql`EXPLAIN QUERY PLAN ${statement}`)
      return (plan?.results ?? []).map((row) => String(row.detail))
    }
    const defaultPlan = await planOf(purgeStatement(otelEvents, orgScope, nowMs, limit))
    const [, purge = sql``] = earlyEventPurge(CONSUMED, orgScope, nowMs, limit)
    const earlyPlan = await planOf(purge)

    const received = expect.stringMatching(
      /^SEARCH t USING .*idx_otel_events_org_received \(org_id=\? AND received_at<\?\)/,
    )
    expect(defaultPlan).toContainEqual(received)
    expect(earlyPlan).toContainEqual(received)
    const evidence = earlyPlan.findIndex((detail) => /^SCAN e\b/.test(detail))
    expect(evidence).toBeGreaterThan(-1)
    expect(earlyPlan[evidence + 1]).toMatch(/^SEARCH t USING .*\(id=\?/)
    expect(earlyPlan.filter((detail) => /^SCAN (t|otel_events)\b/.test(detail))).toEqual([])
  })
})
