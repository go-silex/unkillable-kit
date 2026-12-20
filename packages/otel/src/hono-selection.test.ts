import type { KitD1Database } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { createOtelIngestApp, type OtelIngestSelection } from './hono'
import { METRIC_LOSS_BUCKET_MS } from './metric-losses'
import { createOtelTestDb, ORG_A, ORG_B } from './otel.fixture'
import { encodeProtobufExportResponse } from './otlp-protobuf-response'
import { tracesJson, tracesProtobufBytes } from './otlp-traces.fixture'
import {
  createOtelIngestKey,
  listOtelIngestKeys,
  listOtelSpans,
  revokeOtelIngestKey,
} from './repos'

/** Synthetic records only. */
const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
const W = METRIC_LOSS_BUCKET_MS
const KEEP_METRIC = 'synthetic.requests'
const DROP_METRIC = 'synthetic.noise'
const EVENTS_SQL = 'SELECT event_name FROM otel_events WHERE org_id = ? ORDER BY rowid'
const METRICS_SQL =
  'SELECT metric_name, loss_tracked FROM otel_metrics WHERE org_id = ? ORDER BY rowid'
const LOSSES_SQL = `SELECT org_id, service_name, environment, metric_name, bucket_start, first_at,
    last_at, rejected_points FROM otel_metric_losses ORDER BY org_id, metric_name, bucket_start`

type Kv = { key: string; value: { stringValue: string } }
type Log = { name: string; at: number; error?: string }
type Point = { metric: string; at: number; env?: string }
type Format = 'json' | 'protobuf'
type Partial = { rejected: number; message: string } | null

const str = (key: string, value: string): Kv => ({ key, value: { stringValue: value } })
const nanos = (ms: number) => BigInt(ms) * 1_000_000n
const RESOURCE = [str('service.name', 'synthetic-api')]

function logAttributes(log: Log): Kv[] {
  return [str('event.name', log.name), ...(log.error ? [str('error.type', log.error)] : [])]
}

function pointAttributes(point: Point): Kv[] {
  return point.env ? [str('deployment.environment.name', point.env)] : []
}

function logsJson(logs: Log[]) {
  const logRecords = logs.map((log) => ({
    timeUnixNano: String(nanos(log.at)),
    severityText: 'INFO',
    attributes: logAttributes(log),
  }))
  return JSON.stringify({
    resourceLogs: [{ resource: { attributes: RESOURCE }, scopeLogs: [{ logRecords }] }],
  })
}

function metricsJson(points: Point[]) {
  const metrics = points.map((point) => ({
    name: point.metric,
    gauge: {
      dataPoints: [
        { asDouble: 1, timeUnixNano: String(nanos(point.at)), attributes: pointAttributes(point) },
      ],
    },
  }))
  return JSON.stringify({
    resourceMetrics: [{ resource: { attributes: RESOURCE }, scopeMetrics: [{ metrics }] }],
  })
}

// Minimal OTLP protobuf writer for the same synthetic requests.
function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function varint(value: number): Uint8Array {
  const bytes: number[] = []
  let rest = value
  do {
    bytes.push((rest % 128) | (rest >= 128 ? 128 : 0))
    rest = Math.floor(rest / 128)
  } while (rest)
  return Uint8Array.from(bytes)
}

function field(number: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(varint(number * 8 + 2), varint(bytes.length), bytes)
}

function fixed(number: number, write: (view: DataView) => void): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(8)
  write(new DataView(bytes.buffer))
  return concat(varint(number * 8 + 1), bytes)
}

const text = (value: string) => new TextEncoder().encode(value)
const keyValue = (kv: Kv) =>
  concat(field(1, text(kv.key)), field(2, field(1, text(kv.value.stringValue))))
const RESOURCE_FIELD = field(1, concat(...RESOURCE.map((kv) => field(1, keyValue(kv)))))

function logsProtobuf(logs: Log[]) {
  const records = logs.map((log) =>
    field(
      2,
      concat(
        fixed(1, (view) => view.setBigUint64(0, nanos(log.at), true)),
        field(3, text('INFO')),
        ...logAttributes(log).map((kv) => field(6, keyValue(kv))),
      ),
    ),
  )
  return field(1, concat(RESOURCE_FIELD, field(2, concat(...records))))
}

function metricsProtobuf(points: Point[]) {
  const metrics = points.map((point) => {
    const dataPoint = concat(
      fixed(3, (view) => view.setBigUint64(0, nanos(point.at), true)),
      fixed(4, (view) => view.setFloat64(0, 1, true)),
      ...pointAttributes(point).map((kv) => field(7, keyValue(kv))),
    )
    return field(2, concat(field(1, text(point.metric)), field(5, field(1, dataPoint))))
  })
  return field(1, concat(RESOURCE_FIELD, field(2, concat(...metrics))))
}

/** Organization A keeps failures and its request series; B keeps everything. */
const SELECT: OtelIngestSelection = {
  logs: (record) => (record.orgId === ORG_A ? record.errorType !== null : true),
  metrics: (point) => (point.orgId === ORG_A ? point.metricName === KEEP_METRIC : true),
}

interface EnvOptions {
  select?: OtelIngestSelection
  wrap?: (d1: KitD1Database) => KitD1Database
}

async function createTestEnv(options: EnvOptions = { select: SELECT }) {
  const d1 = await createOtelTestDb()
  const app = createOtelIngestApp({
    getDb: () => (options.wrap ? options.wrap(d1) : d1),
    maxBodyBytes: 8192,
    maxBatchRecords: 3,
    traces: true,
    now: () => T0,
    ...(options.select && { select: options.select }),
  })
  const keys: Record<string, { id: string; token: string }> = {}
  for (const orgId of [ORG_A, ORG_B]) {
    const created = await createOtelIngestKey(d1, { orgId, name: 'k', nowMs: T0 - 60_000 })
    keys[orgId] = { id: created.key.id, token: created.plaintextKey }
  }
  const post = (path: string, format: Format, body: BodyInit, org = ORG_A) =>
    app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keys[org]?.token}`,
        'content-type': format === 'json' ? 'application/json' : 'application/x-protobuf',
      },
      body,
    })
  const rows = async <T>(query: string, ...binds: string[]) =>
    (
      (await d1
        .prepare(query)
        .bind(...binds)
        .all()) as { results?: T[] }
    ).results ?? []
  return {
    d1,
    keys,
    post,
    postLogs: (format: Format, logs: Log[], org = ORG_A) =>
      post('/v1/logs', format, format === 'json' ? logsJson(logs) : logsProtobuf(logs), org),
    postMetrics: (format: Format, points: Point[], org = ORG_A) =>
      post(
        '/v1/metrics',
        format,
        format === 'json' ? metricsJson(points) : metricsProtobuf(points),
        org,
      ),
    events: async (org = ORG_A) =>
      (await rows<{ event_name: string }>(EVENTS_SQL, org)).map((row) => row.event_name),
    metrics: (org = ORG_A) => rows<{ metric_name: string; loss_tracked: number }>(METRICS_SQL, org),
    losses: () => rows<Record<string, unknown>>(LOSSES_SQL),
    lastUsedAt: async () =>
      (await listOtelIngestKeys(d1, ORG_A)).find((key) => key.id === keys[ORG_A]?.id)?.lastUsedAt,
  }
}

type Env = Awaited<ReturnType<typeof createTestEnv>>

/** The partial success either format answered, normalized to compare with `expected`. */
async function partial(res: Response, format: Format, signal: 'logs' | 'metrics') {
  expect(res.status).toBe(200)
  if (format === 'protobuf') return new Uint8Array(await res.arrayBuffer())
  const body = (await res.json()) as { partialSuccess?: Record<string, string | number> }
  const count = signal === 'logs' ? 'rejectedLogRecords' : 'rejectedDataPoints'
  return body.partialSuccess
    ? { rejected: body.partialSuccess[count], message: body.partialSuccess.errorMessage }
    : null
}

function expected(format: Format, value: Partial) {
  return format === 'json' ? value : encodeProtobufExportResponse(value ?? undefined)
}

const FORMATS: Format[] = ['json', 'protobuf']
// Same severity and service: only the failure differs.
const LOGS: Log[] = [
  { name: 'step.ok', at: T0 },
  { name: 'step.failed', at: T0 + 1, error: 'timeout' },
  { name: 'step.ok', at: T0 + 2 },
]

describe.each(FORMATS)('OTLP ingest selection over %s', (format) => {
  it('applies each Organization its own policy to same-severity logs', async () => {
    const env = await createTestEnv()
    expect(await partial(await env.postLogs(format, LOGS), format, 'logs')).toEqual(
      expected(format, {
        rejected: 2,
        message: '2 log records excluded by the ingestion selection',
      }),
    )
    expect(await partial(await env.postLogs(format, LOGS, ORG_B), format, 'logs')).toEqual(
      expected(format, null),
    )
    expect(await env.events(ORG_A)).toEqual(['step.failed'])
    expect(await env.events(ORG_B)).toEqual(['step.ok', 'step.failed', 'step.ok'])
  })

  it('applies the batch cap before selection and keeps record order', async () => {
    const env = await createTestEnv()
    const logs: Log[] = [
      { name: 'a.failed', at: T0, error: 'e' },
      { name: 'b.ok', at: T0 + 1 },
      { name: 'c.failed', at: T0 + 2, error: 'e' },
      // Past the cap of 3: the excluded record above does not free its slot.
      { name: 'd.failed', at: T0 + 3, error: 'e' },
      { name: 'e.failed', at: T0 + 4, error: 'e' },
    ]
    expect(await partial(await env.postLogs(format, logs), format, 'logs')).toEqual(
      expected(format, {
        rejected: 3,
        message: 'Batch limit (3) exceeded; 1 log records excluded by the ingestion selection',
      }),
    )
    expect(await env.events()).toEqual(['a.failed', 'c.failed'])
  })

  it('reports a fully excluded log batch and stores nothing', async () => {
    const env = await createTestEnv()
    const logs = LOGS.filter((log) => !log.error)
    expect(await partial(await env.postLogs(format, logs), format, 'logs')).toEqual(
      expected(format, {
        rejected: 2,
        message: '2 log records excluded by the ingestion selection',
      }),
    )
    expect(await env.events()).toEqual([])
  })

  it('marks excluded metric points as losses of their own scope only', async () => {
    const env = await createTestEnv()
    const points: Point[] = [
      { metric: KEEP_METRIC, at: T0, env: 'staging' },
      { metric: DROP_METRIC, at: T0 + 1, env: 'staging' },
      // Without an environment no scoped reader would match it: no marker, never an
      // Organization-wide one.
      { metric: DROP_METRIC, at: T0 + W },
    ]
    expect(await partial(await env.postMetrics(format, points), format, 'metrics')).toEqual(
      expected(format, {
        rejected: 2,
        message: '2 data points excluded by the ingestion selection',
      }),
    )
    expect(await env.metrics()).toEqual([{ metric_name: KEEP_METRIC, loss_tracked: 1 }])
    expect(await env.losses()).toEqual([
      {
        org_id: ORG_A,
        service_name: 'synthetic-api',
        environment: 'staging',
        metric_name: DROP_METRIC,
        bucket_start: T0,
        first_at: T0 + 1,
        last_at: T0 + 1,
        rejected_points: 1,
      },
    ])
    expect(await partial(await env.postMetrics(format, points, ORG_B), format, 'metrics')).toEqual(
      expected(format, null),
    )
    expect((await env.metrics(ORG_B)).map((row) => row.metric_name)).toEqual([
      KEEP_METRIC,
      DROP_METRIC,
      DROP_METRIC,
    ])
  })

  it('counts cap rejections and exclusions once each and marks both', async () => {
    const env = await createTestEnv()
    const points: Point[] = [
      { metric: DROP_METRIC, at: T0, env: 'staging' },
      { metric: KEEP_METRIC, at: T0 + 1, env: 'staging' },
      { metric: DROP_METRIC, at: T0 + 2, env: 'staging' },
      // Past the cap of 3, although two admitted points were excluded.
      { metric: KEEP_METRIC, at: T0 + W, env: 'staging' },
    ]
    expect(await partial(await env.postMetrics(format, points), format, 'metrics')).toEqual(
      expected(format, {
        rejected: 3,
        message:
          'Some metric data points were rejected (invalid value, unsupported data or batch limit); 2 data points excluded by the ingestion selection',
      }),
    )
    expect(await env.metrics()).toEqual([{ metric_name: KEEP_METRIC, loss_tracked: 1 }])
    expect((await env.losses()).map((row) => [row.metric_name, row.rejected_points])).toEqual([
      [DROP_METRIC, 2],
      [KEEP_METRIC, 1],
    ])
  })

  it('marks a fully excluded metric batch without storing a point', async () => {
    const env = await createTestEnv()
    const points: Point[] = [{ metric: DROP_METRIC, at: T0, env: 'staging' }]
    expect(await partial(await env.postMetrics(format, points), format, 'metrics')).toEqual(
      expected(format, {
        rejected: 1,
        message: '1 data points excluded by the ingestion selection',
      }),
    )
    expect(await env.metrics()).toEqual([])
    expect((await env.losses()).map((row) => row.rejected_points)).toEqual([1])
  })

  it('writes nothing when the selection throws, answers a non-boolean or rewrites a row', async () => {
    const fail = () => {
      throw new Error('policy unavailable')
    }
    const failures: OtelIngestSelection[] = [
      { logs: fail, metrics: fail },
      { logs: () => JSON.parse('"yes"'), metrics: () => JSON.parse('1') },
      {
        logs: (record) => Boolean(Object.assign(record, { orgId: ORG_B })),
        metrics: (point) => Boolean(Object.assign(point, { value: 0 })),
      },
    ]
    for (const select of failures) {
      const env = await createTestEnv({ select })
      const before = await env.lastUsedAt()
      const responses = {
        logs: await env.postLogs(format, LOGS),
        metrics: await env.postMetrics(format, [{ metric: KEEP_METRIC, at: T0, env: 'staging' }]),
      }
      for (const [signal, res] of Object.entries(responses)) {
        expect(res.status).toBe(500)
        if (format === 'json') {
          expect(await res.json()).toEqual({ code: 13, message: `Failed to select OTLP ${signal}` })
        }
      }
      expect(await env.events(ORG_A)).toEqual([])
      expect(await env.events(ORG_B)).toEqual([])
      expect(await env.metrics()).toEqual([])
      expect(await env.losses()).toEqual([])
      // JSON records key usage on authentication, as for any failure; protobuf only with a write.
      if (format === 'protobuf') expect(await env.lastUsedAt()).toBe(before)
    }
  })

  it('never selects malformed, oversized or unauthenticated requests', async () => {
    let calls = 0
    const count = () => {
      calls += 1
      return true
    }
    const env = await createTestEnv({ select: { logs: count, metrics: count } })
    for (const [signal, envelope] of [
      ['logs', 'resourceLogs'],
      ['metrics', 'resourceMetrics'],
    ]) {
      const malformed = format === 'json' ? `{"${envelope}":"nope"}` : Uint8Array.of(0x0a, 0xff)
      expect((await env.post(`/v1/${signal}`, format, malformed)).status).toBe(400)
    }
    const oversized = Array.from({ length: 60 }, () => LOGS).flat()
    expect((await env.postLogs(format, oversized)).status).toBe(413)
    await revokeOtelIngestKey(env.d1, { orgId: ORG_A, keyId: env.keys[ORG_A]?.id ?? '' })
    expect((await env.postLogs(format, LOGS)).status).toBe(401)
    expect(calls).toBe(0)
  })

  it('answers 401 and stores nothing when admission is lost after selection', async () => {
    const suspend = (db: KitD1Database) =>
      db.prepare("UPDATE organization SET status = 'suspended' WHERE id = ?").bind(ORG_A).run()
    const mixed: Point[] = [
      { metric: KEEP_METRIC, at: T0, env: 'staging' },
      { metric: DROP_METRIC, at: T0, env: 'staging' },
    ]
    const excluded: Point[] = [{ metric: DROP_METRIC, at: T0, env: 'staging' }]
    const requests = [
      (env: Env) => env.postLogs(format, LOGS),
      (env: Env) =>
        env.postLogs(
          format,
          LOGS.filter((log) => !log.error),
        ),
      (env: Env) => env.postMetrics(format, mixed),
      (env: Env) => env.postMetrics(format, excluded),
    ]
    for (const send of requests) {
      // Admission is lost after authentication, at the first D1 batch.
      const env = await createTestEnv({
        select: SELECT,
        wrap: (db) => ({
          ...db,
          batch: async (statements: unknown[]) => {
            await suspend(db)
            return db.batch?.(statements)
          },
        }),
      })
      expect((await send(env)).status).toBe(401)
      expect(await env.events()).toEqual([])
      expect(await env.metrics()).toEqual([])
      expect(await env.losses()).toEqual([])
    }

    // Admission lost right after the marker write committed: the answer follows what was written.
    const env = await createTestEnv({
      select: SELECT,
      wrap: (db) => ({
        ...db,
        batch: async (statements: unknown[]) => {
          const results = await db.batch?.(statements)
          const markers = await db.prepare('SELECT 1 FROM otel_metric_losses').first()
          if (markers) await suspend(db)
          return results
        },
      }),
    })
    expect(await partial(await env.postMetrics(format, excluded), format, 'metrics')).toEqual(
      expected(format, {
        rejected: 1,
        message: '1 data points excluded by the ingestion selection',
      }),
    )
    expect((await env.losses()).map((row) => row.rejected_points)).toEqual([1])
  })

  it('leaves spans untouched', async () => {
    const never = () => {
      throw new Error('selection must not run for spans')
    }
    const env = await createTestEnv({ select: { logs: never, metrics: never } })
    const body = format === 'json' ? JSON.stringify(tracesJson) : tracesProtobufBytes()
    expect((await env.post('/v1/traces', format, body)).status).toBe(200)
    expect((await listOtelSpans(env.d1, { orgId: ORG_A })).items).toHaveLength(2)
  })

  it('stores every record when no predicate is given', async () => {
    for (const options of [{}, { select: {} }]) {
      const env = await createTestEnv(options)
      expect(await partial(await env.postLogs(format, LOGS), format, 'logs')).toEqual(
        expected(format, null),
      )
      const points: Point[] = [{ metric: DROP_METRIC, at: T0, env: 'staging' }]
      expect(await partial(await env.postMetrics(format, points), format, 'metrics')).toEqual(
        expected(format, null),
      )
      expect(await env.events()).toEqual(['step.ok', 'step.failed', 'step.ok'])
      expect(await env.metrics()).toEqual([{ metric_name: DROP_METRIC, loss_tracked: 1 }])
    }
  })
})
