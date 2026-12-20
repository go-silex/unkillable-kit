import type { KitD1Database } from '@kit/db'
import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createOtelIngestApp } from './hono'
import { MAX_METRIC_LOSS_MARKERS, METRIC_LOSS_BUCKET_MS } from './metric-losses'
import { createOtelTestDb, ORG_A, ORG_B } from './otel.fixture'
import { parseOtlpMetricsRequest } from './otlp-metrics'
import {
  createOtelIngestKey,
  insertOtelMetrics,
  listOtelMetrics,
  purgeExpiredMetricLosses,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'

/** Synthetic scopes only. */
const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
const W = METRIC_LOSS_BUCKET_MS
const DAY = 86_400_000
const METRIC = 'cloudflare.worker.coverage'
const LOSSES_SQL = `SELECT org_id, service_name, environment, metric_name, bucket_start, first_at,
    last_at, rejected_points, received_at FROM otel_metric_losses
  ORDER BY org_id, service_name, environment, metric_name, bucket_start`
/** Provenance of stored points, in write order. */
const TRACKED_SQL = 'SELECT loss_tracked FROM otel_metrics ORDER BY rowid'

type Kv = { key: string; value: { stringValue: string } | { intValue: string } }
type Point = { at: number; value?: number; env?: string | number }
type Resource = { service?: string; release?: string; env?: string; extra?: Kv[]; points: Point[] }
type LossRow = {
  org_id: string
  service_name: string
  environment: string
  metric_name: string
  bucket_start: number
  first_at: number
  last_at: number
  rejected_points: number
  received_at: number
}

const nanos = (ms: number) => BigInt(ms) * 1_000_000n
const str = (key: string, value: string): Kv => ({ key, value: { stringValue: value } })

function resourceAttributes(resource: Resource): Kv[] {
  return [
    ...(resource.service ? [str('service.name', resource.service)] : []),
    ...(resource.release ? [str('service.version', resource.release)] : []),
    ...(resource.env ? [str('deployment.environment.name', resource.env)] : []),
    ...(resource.extra ?? []),
  ]
}

function pointEnv(point: Point): Kv[] {
  if (point.env === undefined) return []
  const key = 'deployment.environment.name'
  return typeof point.env === 'string'
    ? [str(key, point.env)]
    : [{ key, value: { intValue: String(point.env) } }]
}

function jsonRequest(resources: Resource[]) {
  return JSON.stringify({
    resourceMetrics: resources.map((resource) => ({
      resource: { attributes: resourceAttributes(resource) },
      scopeMetrics: [
        {
          metrics: [
            {
              name: METRIC,
              gauge: {
                dataPoints: resource.points.map((point) => ({
                  asDouble: point.value ?? 1,
                  timeUnixNano: String(nanos(point.at)),
                  attributes: pointEnv(point),
                })),
              },
            },
          ],
        },
      ],
    })),
  })
}

/** The same request as the OTLP protobuf wire format (`ExportMetricsServiceRequest`). */
function protobufRequest(resources: Resource[]): Uint8Array<ArrayBuffer> {
  const text = (value: string) => new TextEncoder().encode(value)
  const concat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.length
    }
    return out
  }
  const varint = (value: number) => {
    const bytes: number[] = []
    let rest = value
    do {
      bytes.push((rest % 128) | (rest >= 128 ? 128 : 0))
      rest = Math.floor(rest / 128)
    } while (rest)
    return Uint8Array.from(bytes)
  }
  const field = (number: number, bytes: Uint8Array) =>
    concat(varint(number * 8 + 2), varint(bytes.length), bytes)
  const fixed = (number: number, write: (view: DataView) => void) => {
    const bytes = new Uint8Array(8)
    write(new DataView(bytes.buffer))
    return concat(varint(number * 8 + 1), bytes)
  }
  const keyValue = (kv: Kv) =>
    concat(
      field(1, text(kv.key)),
      field(
        2,
        'stringValue' in kv.value
          ? field(1, text(kv.value.stringValue))
          : concat(varint(3 * 8), varint(Number(kv.value.intValue))),
      ),
    )
  const point = (p: Point) =>
    concat(
      fixed(3, (view) => view.setBigUint64(0, nanos(p.at), true)),
      fixed(4, (view) => view.setFloat64(0, p.value ?? 1, true)),
      ...pointEnv(p).map((kv) => field(7, keyValue(kv))),
    )
  const metric = (points: Point[]) =>
    concat(field(1, text(METRIC)), field(5, concat(...points.map((p) => field(1, point(p))))))
  const bytes = concat(
    ...resources.map((resource) =>
      field(
        1,
        concat(
          field(1, concat(...resourceAttributes(resource).map((kv) => field(1, keyValue(kv))))),
          field(2, field(2, metric(resource.points))),
        ),
      ),
    ),
  )
  return new Uint8Array(bytes)
}

type TrackedRow = { loss_tracked: number }
const tracked = async (d1: KitD1Database) => {
  const { results = [] } = (await d1.prepare(TRACKED_SQL).all()) as { results?: TrackedRow[] }
  return results.map((row) => row.loss_tracked)
}

async function createTestEnv(d1?: KitD1Database, maxBatchRecords = 2, nowMs = T0) {
  const db = d1 ?? (await createOtelTestDb())
  const app = createOtelIngestApp({
    getDb: () => db,
    maxBodyBytes: 512 * 1024,
    maxBatchRecords,
    now: () => nowMs,
  })
  const keys: Record<string, string> = {}
  for (const orgId of [ORG_A, ORG_B]) {
    keys[orgId] = (await createOtelIngestKey(db, { orgId, name: 'k', nowMs: T0 })).plaintextKey
  }
  const post = (resources: Resource[], { protobuf = false, org = ORG_A } = {}) =>
    app.request('/v1/metrics', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keys[org]}`,
        'content-type': protobuf ? 'application/x-protobuf' : 'application/json',
      },
      body: protobuf ? protobufRequest(resources) : jsonRequest(resources),
    })
  const losses = async () =>
    ((await db.prepare(LOSSES_SQL).all()) as { results?: LossRow[] }).results ?? []
  return { d1: db, post, losses }
}

/** Release 1.0.0 fills the cap; release 1.1.0 of the same scope and windows is rejected. */
const ROLLOUT: Resource[] = [
  {
    service: 'atelier-api',
    release: '1.0.0',
    env: 'staging',
    points: [{ at: T0 }, { at: T0 + W }],
  },
  {
    service: 'atelier-api',
    release: '1.1.0',
    env: 'staging',
    points: [{ at: T0 + 1 }, { at: T0 + W + 1 }],
  },
]

const marker = (bucket: number, first: number, last: number, count = 1) => ({
  org_id: ORG_A,
  service_name: 'atelier-api',
  environment: 'staging',
  metric_name: METRIC,
  bucket_start: bucket,
  first_at: first,
  last_at: last,
  rejected_points: count,
  received_at: T0,
})

describe('metric loss markers (otel_metric_losses)', () => {
  it('marks the scope and buckets of points past the cap, in JSON and protobuf alike', async () => {
    for (const protobuf of [false, true]) {
      const { d1, post, losses } = await createTestEnv()
      const res = await post(ROLLOUT, { protobuf })
      expect(res.status).toBe(200)
      if (!protobuf) {
        expect(await res.json()).toMatchObject({ partialSuccess: { rejectedDataPoints: 2 } })
      }
      const stored = (await listOtelMetrics(d1, { orgId: ORG_A })).items
      expect(stored.map((row) => row.serviceVersion)).toEqual(['1.0.0', '1.0.0'])
      expect(await losses()).toEqual([
        marker(T0, T0 + 1, T0 + 1),
        marker(T0 + W, T0 + W + 1, T0 + W + 1),
      ])
    }
  })

  it('stores the points of a receiver recording its losses as tracked, others not', async () => {
    const { d1, post } = await createTestEnv(undefined, 500)
    // Lossless and lossy requests alike, in JSON and protobuf.
    expect((await post(ROLLOUT)).status).toBe(200)
    expect((await post(ROLLOUT, { protobuf: true })).status).toBe(200)
    const capped = await createTestEnv(d1)
    expect((await capped.post(ROLLOUT)).status).toBe(200)
    expect(await tracked(d1)).toEqual(Array(10).fill(1))
    // A writer that does not record losses (an earlier receiver) leaves its points untracked.
    const key = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'legacy', nowMs: T0 })
    const { metrics } = parseOtlpMetricsRequest(JSON.parse(jsonRequest(ROLLOUT)), {
      orgId: ORG_A,
      receivedAt: T0,
      captureContent: false,
    })
    await insertOtelMetrics(d1, { keyId: key.key.id, orgId: ORG_A }, metrics)
    expect((await tracked(d1)).slice(10)).toEqual([0, 0, 0, 0])
  })

  it('writes nothing without a rejected point', async () => {
    const { post, losses } = await createTestEnv(undefined, 500)
    expect((await post(ROLLOUT)).status).toBe(200)
    expect(await losses()).toEqual([])
  })

  it('merges repeated losses into one row per bucket and counts every point', async () => {
    const { post, losses } = await createTestEnv()
    await post(ROLLOUT)
    await post(ROLLOUT)
    await post([ROLLOUT[0]!, { ...ROLLOUT[1]!, points: [{ at: T0 + 7 }] }])
    expect(await losses()).toEqual([
      marker(T0, T0 + 1, T0 + 7, 3),
      marker(T0 + W, T0 + W + 1, T0 + W + 1, 2),
    ])
  })

  it('bounds the markers of one request and still covers every lost point', async () => {
    const { post, losses } = await createTestEnv(undefined, 1)
    // One scope losing points in 100 scattered buckets.
    const times = Array.from(
      { length: 100 },
      (_, index) => T0 + index * ((index % 7) + 1) * W + index,
    )
    await post([
      {
        service: 'atelier-api',
        env: 'staging',
        points: [{ at: T0 - W }, ...times.map((at) => ({ at }))],
      },
    ])
    const rows = await losses()
    expect(rows.length).toBeLessThanOrEqual(MAX_METRIC_LOSS_MARKERS)
    for (const at of times) {
      expect(rows.some((row) => row.first_at <= at && at <= row.last_at)).toBe(true)
    }
    expect(rows.reduce((sum, row) => sum + row.rejected_points, 0)).toBe(times.length)

    // 40 services losing one point each: the later ones fold into a marker for every scope.
    const scoped = await createTestEnv(undefined, 1)
    const services = Array.from({ length: 40 }, (_, index) => `svc-${index}`)
    await scoped.post(
      services.map((service, index) => ({ service, env: 'staging', points: [{ at: T0 + index }] })),
    )
    const scopedRows = await scoped.losses()
    expect(scopedRows.length).toBeLessThanOrEqual(MAX_METRIC_LOSS_MARKERS)
    const any = scopedRows.find((row) => row.service_name === '')
    expect(any).toMatchObject({ environment: '', metric_name: '' })
    for (const [index, service] of services.slice(1).entries()) {
      const at = T0 + index + 1
      const own = scopedRows.find((row) => row.service_name === service)
      const covering = own ?? any
      expect(covering!.first_at <= at && at <= covering!.last_at).toBe(true)
    }
  })

  it('scopes a lost point by its own environment, else its resource one, and skips unscoped points', async () => {
    const { post, losses } = await createTestEnv(undefined, 1)
    await post([
      {
        service: 'atelier-api',
        env: 'staging',
        points: [{ at: T0 }, { at: T0 + 1, env: 'production' }],
      },
      { service: 'atelier-api', env: 'staging', points: [{ at: T0 + 2, env: 7 }] },
      { service: 'atelier-api', points: [{ at: T0 + 3 }] },
      { env: 'staging', points: [{ at: T0 + 4 }] },
    ])
    expect(await losses()).toEqual([{ ...marker(T0, T0 + 1, T0 + 1), environment: 'production' }])
  })

  it('scopes a lost point by the environment its stored attributes would have kept', async () => {
    const { d1, post, losses } = await createTestEnv(undefined, 1)
    // Smaller resource attributes fill the resource budget, so the environment is not stored.
    const extra = Array.from({ length: 64 }, (_, index) =>
      str(`x${String(index).padStart(2, '0')}`, 'a'.repeat(26)),
    )
    await post([
      { service: 'atelier-api', env: 'staging', extra, points: [{ at: T0 }, { at: T0 + 1 }] },
    ])
    const [kept] = (await listOtelMetrics(d1, { orgId: ORG_A })).items
    expect(kept!.attributes).not.toHaveProperty(['deployment.environment.name'])
    expect(await losses()).toEqual([])
  })

  it('records losses only for the key Organization and only while the key is admitted', async () => {
    const { d1, post, losses } = await createTestEnv()
    await post(ROLLOUT, { org: ORG_B })
    const rows = await losses()
    expect(rows.map((row) => row.org_id)).toEqual([ORG_B, ORG_B])

    const created = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'gone', nowMs: T0 })
    await revokeOtelIngestKey(d1, { orgId: ORG_A, keyId: created.key.id, nowMs: T0 })
    const markers = [
      {
        serviceName: 'atelier-api',
        environment: 'staging',
        metricName: METRIC,
        bucketStart: T0,
        firstAt: T0,
        lastAt: T0,
        rejectedPoints: 1,
      },
    ]
    await insertOtelMetrics(d1, { keyId: created.key.id, orgId: ORG_A }, [], {
      markers,
      receivedAt: T0,
    })
    expect(await losses()).toEqual(rows)
  })

  it('expires markers with the Organization retention', async () => {
    const { d1, post, losses } = await createTestEnv()
    await post(ROLLOUT)
    await post(ROLLOUT, { org: ORG_B })
    await upsertOtelOrgSettings(d1, { orgId: ORG_B, retentionDays: 1, nowMs: T0 })
    expect(await purgeExpiredMetricLosses(d1, { nowMs: T0 + DAY + 1 })).toEqual({
      deletedLosses: 2,
      hasMore: false,
    })
    expect((await losses()).map((row) => row.org_id)).toEqual([ORG_A, ORG_A])
    expect(
      await purgeExpiredMetricLosses(d1, { orgId: ORG_A, nowMs: T0 + 90 * DAY + 1, limit: 1 }),
    ).toEqual({
      deletedLosses: 1,
      hasMore: true,
    })
  })

  it('keeps ingestion unchanged before the set, which keeps history untracked', async () => {
    const sqlite = new Database(':memory:')
    onTestFinished(() => {
      sqlite.close()
    })
    for (const file of kitSchemaFiles()) {
      if (file !== '0043_otel_metric_losses.sql') sqlite.exec(readKitSchemaSql(file))
    }
    const insertOrg = sqlite.prepare(
      "INSERT INTO organization (id, name, slug, created_at, status) VALUES (?, ?, ?, 0, 'active')",
    )
    for (const orgId of [ORG_A, ORG_B]) insertOrg.run(orgId, orgId, orgId)
    const d1 = createSqliteD1(sqlite)
    const { post, losses } = await createTestEnv(d1)
    for (const protobuf of [false, true]) {
      const res = await post(ROLLOUT, { protobuf })
      expect(res.status).toBe(200)
    }
    expect((await listOtelMetrics(d1, { orgId: ORG_A })).items).toHaveLength(4)

    // Applied to a non-empty history: earlier points stay untracked.
    sqlite.exec(readKitSchemaSql('0043_otel_metric_losses.sql'))
    expect(await tracked(d1)).toEqual([0, 0, 0, 0])
    // Not yet re-checked by a lossless request: still written untracked.
    expect((await post([ROLLOUT[0]!])).status).toBe(200)
    // A lossy request re-checks, then records its markers and tracked points.
    expect((await post(ROLLOUT)).status).toBe(200)
    expect(await losses()).toHaveLength(2)
    expect(await tracked(d1)).toEqual([0, 0, 0, 0, 0, 0, 1, 1])
  })
})
