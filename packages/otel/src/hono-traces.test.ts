import { gzipSync } from 'node:zlib'
import type { KitD1Database } from '@kit/db'
import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createOtelIngestApp } from './hono'
import { createOtelTestDb, logsRequest, metricsRequest, ORG_A, ORG_B } from './otel.fixture'
import { encodeProtobufExportResponse } from './otlp-protobuf-response'
import {
  CHILD_SPAN_ID,
  ROOT_SPAN_ID,
  TRACE_ID,
  tracesJson,
  tracesProtobufBytes,
} from './otlp-traces.fixture'
import {
  createOtelIngestKey,
  getOtelTrace,
  listOtelEvents,
  listOtelIngestKeys,
  listOtelMetrics,
  listOtelSpans,
  purgeExpiredTelemetry,
  purgeExpiredTraces,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
const DAY_MS = 86_400_000
const JSON_TYPE = 'application/json'
const PROTOBUF_TYPE = 'application/x-protobuf'
const PARTIAL_MESSAGE =
  'Some spans were rejected (invalid identifiers or times, unsupported kind or status, or batch limit)'
const [ROOT_SPAN, CHILD_SPAN] = tracesJson.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
const FAIL_CHILD_INSERT = `CREATE TRIGGER fail_child BEFORE INSERT ON otel_spans
  WHEN NEW.span_id = 'eee19b7ec3c1b175' BEGIN SELECT RAISE(ABORT, 'storage failure'); END`

interface EnvOptions {
  d1?: KitD1Database
  wrap?: (d1: KitD1Database) => KitD1Database
  traces?: boolean
  maxBatchRecords?: number
}

async function createTestEnv(options: EnvOptions = {}) {
  const d1 = options.d1 ?? (await createOtelTestDb())
  const { wrap } = options
  const app = createOtelIngestApp({
    getDb: () => (wrap ? wrap(d1) : d1),
    maxBodyBytes: 4096,
    maxBatchRecords: options.maxBatchRecords ?? 500,
    traces: options.traces ?? true,
    now: () => T0,
  })
  const keys: Record<string, string> = {}
  for (const orgId of [ORG_A, ORG_B]) {
    keys[orgId] = (await createOtelIngestKey(d1, { orgId, name: 'k', nowMs: T0 })).plaintextKey
  }
  const post = (
    body: BodyInit,
    { type = JSON_TYPE, org = ORG_A, path = '/v1/traces', ...extra }: Record<string, string> = {},
  ) =>
    app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${keys[org]}`, 'content-type': type, ...extra },
      body,
    })
  const spanIds = async (orgId = ORG_A) =>
    (await getOtelTrace(d1, { orgId, traceId: TRACE_ID })).spans.map((span) => span.spanId)
  return { d1, post, spanIds }
}

function spansRequest(spans: unknown[]) {
  return JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] })
}

describe('POST /v1/traces', () => {
  it('is not mounted unless the app opts in', async () => {
    const { post } = await createTestEnv({ traces: false })
    expect((await post(JSON.stringify(tracesJson))).status).toBe(404)
  })

  it('stores one projection from JSON, protobuf and gzip, answering in the request format', async () => {
    const bodies: [BodyInit, Record<string, string>][] = [
      [JSON.stringify(tracesJson), {}],
      [tracesProtobufBytes(), { type: PROTOBUF_TYPE }],
      [gzipSync(JSON.stringify(tracesJson)), { 'content-encoding': 'gzip' }],
      [gzipSync(tracesProtobufBytes()), { type: PROTOBUF_TYPE, 'content-encoding': 'gzip' }],
    ]
    const projections: unknown[] = []
    for (const [body, extra] of bodies) {
      const { d1, post } = await createTestEnv()
      const res = await post(body, extra)
      expect(res.status).toBe(200)
      if (extra.type === PROTOBUF_TYPE) {
        expect(res.headers.get('content-type')).toBe(PROTOBUF_TYPE)
        expect(new Uint8Array(await res.arrayBuffer())).toEqual(
          encodeProtobufExportResponse({ rejected: 2, message: PARTIAL_MESSAGE }),
        )
      } else {
        expect(await res.json()).toEqual({
          partialSuccess: { rejectedSpans: 2, errorMessage: PARTIAL_MESSAGE },
        })
      }
      const { spans } = await getOtelTrace(d1, { orgId: ORG_A, traceId: TRACE_ID })
      expect(spans.map((span) => [span.spanId, span.parentSpanId])).toEqual([
        [ROOT_SPAN_ID, null],
        [CHILD_SPAN_ID, ROOT_SPAN_ID],
      ])
      projections.push(spans.map(({ id, ...row }) => row))
    }
    for (const projection of projections.slice(1)) expect(projection).toEqual(projections[0])
  })

  it('maps malformed envelopes, size and media errors to OTLP statuses without writes', async () => {
    const { d1, post } = await createTestEnv()
    const cases: [BodyInit, Record<string, string>, number][] = [
      ['{not json', {}, 400],
      [JSON.stringify({ resourceSpans: 'nope' }), {}, 400],
      [`${'['.repeat(65)}${']'.repeat(65)}`, {}, 400],
      [new Uint8Array([0x0a, 0x05, 0x12]), { type: PROTOBUF_TYPE }, 400],
      [new Uint8Array([0x0a, 0x02, 0x12, 0x80]), { type: PROTOBUF_TYPE }, 400],
      [new Uint8Array([1, 2, 3]), { 'content-encoding': 'gzip' }, 400],
      [gzipSync(JSON.stringify({ pad: 'x'.repeat(10_000) })), { 'content-encoding': 'gzip' }, 413],
      ['{}', { 'content-length': '999999' }, 413],
      ['{}', { 'content-encoding': 'br' }, 415],
      ['{}', { type: 'text/plain' }, 415],
    ]
    for (const [body, extra, status] of cases) {
      const res = await post(body, extra)
      expect(res.status).toBe(status)
      if (extra.type === PROTOBUF_TYPE) {
        expect(res.headers.get('content-type')).toBe(PROTOBUF_TYPE)
      } else {
        expect(await res.json()).toMatchObject({ code: expect.any(Number) })
      }
    }
    expect((await listOtelSpans(d1, { orgId: ORG_A })).items).toEqual([])
    expect(await (await post('{}')).json()).toEqual({})
  })

  it('reports spans over the batch cap and keeps exporter retries idempotent', async () => {
    const { d1, post, spanIds } = await createTestEnv({ maxBatchRecords: 1 })
    expect(await (await post(JSON.stringify(tracesJson))).json()).toEqual({
      partialSuccess: { rejectedSpans: 3, errorMessage: PARTIAL_MESSAGE },
    })
    expect(await spanIds()).toEqual([ROOT_SPAN_ID])
    // A retried export, or a duplicate inside one request, keeps one row per span.
    const retry = await createTestEnv({ d1, maxBatchRecords: 2 })
    expect(await (await retry.post(spansRequest([ROOT_SPAN, ROOT_SPAN]))).json()).toEqual({})
    expect(await spanIds()).toEqual([ROOT_SPAN_ID])
  })

  it('isolates overlapping trace ids between Organizations', async () => {
    const { d1, post, spanIds } = await createTestEnv()
    await post(JSON.stringify(tracesJson), { org: ORG_A })
    expect((await post(spansRequest([CHILD_SPAN]), { org: ORG_B })).status).toBe(200)
    expect(await spanIds(ORG_A)).toEqual([ROOT_SPAN_ID, CHILD_SPAN_ID])
    const b = await getOtelTrace(d1, { orgId: ORG_B, traceId: TRACE_ID.toUpperCase() })
    expect(b).toMatchObject({ orgId: ORG_B, traceId: TRACE_ID, truncated: false })
    expect(b.spans.map((span) => [span.orgId, span.spanId])).toEqual([[ORG_B, CHILD_SPAN_ID]])
    expect((await listOtelSpans(d1, { orgId: ORG_B })).items).toHaveLength(1)
    expect(await spanIds('org-c')).toEqual([])
  })

  it('answers 401 and writes nothing when admission is lost during the upload', async () => {
    let keyId = ''
    const revokeKey = (db: KitD1Database) => revokeOtelIngestKey(db, { orgId: ORG_A, keyId })
    const suspendOrg = (db: KitD1Database) =>
      db.prepare("UPDATE organization SET status = 'suspended' WHERE id = ?").bind(ORG_A).run()
    const allRejected = spansRequest([{ ...ROOT_SPAN, traceId: '0'.repeat(32) }])
    const bodies: [BodyInit, string][] = [
      [JSON.stringify(tracesJson), JSON_TYPE],
      [tracesProtobufBytes(), PROTOBUF_TYPE],
      [allRejected, JSON_TYPE],
    ]
    for (const loseAdmission of [revokeKey, suspendOrg]) {
      for (const [body, type] of bodies) {
        const { d1, post } = await createTestEnv({
          wrap: (db) => ({
            ...db,
            batch: async (statements: unknown[]) => {
              await loseAdmission(db)
              return db.batch?.(statements)
            },
          }),
        })
        keyId = (await listOtelIngestKeys(d1, ORG_A))[0]?.id ?? ''
        const res = await post(body, { type })
        expect(res.status).toBe(401)
        expect((await listOtelSpans(d1, { orgId: ORG_A })).items).toEqual([])
        expect((await listOtelIngestKeys(d1, ORG_A))[0]?.lastUsedAt).toBeNull()
      }
    }
  })

  it('writes neither spans nor key usage when storage fails mid-write', async () => {
    const { d1, post } = await createTestEnv()
    await d1.prepare(FAIL_CHILD_INSERT).run()
    const res = await post(JSON.stringify(tracesJson))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ code: 13, message: 'Failed to store OTLP traces' })
    expect((await listOtelSpans(d1, { orgId: ORG_A })).items).toEqual([])
    expect((await listOtelIngestKeys(d1, ORG_A))[0]?.lastUsedAt).toBeNull()
    expect((await post('{', { type: JSON_TYPE })).status).toBe(400)
    expect((await listOtelIngestKeys(d1, ORG_A))[0]?.lastUsedAt).toBeNull()
    await d1.prepare('DROP TRIGGER fail_child').run()
    expect((await post(JSON.stringify(tracesJson))).status).toBe(200)
    expect((await listOtelIngestKeys(d1, ORG_A))[0]?.lastUsedAt).toBe(T0)
  })
})

describe('trace lookup and retention', () => {
  it('bounds lookups, validates ids and paginates spans per Organization', async () => {
    const { d1, post } = await createTestEnv()
    await post(JSON.stringify(tracesJson))
    const first = await getOtelTrace(d1, { orgId: ORG_A, traceId: TRACE_ID, limit: 1 })
    expect(first).toMatchObject({ truncated: true, spans: [{ spanId: ROOT_SPAN_ID }] })
    for (const traceId of ['0'.repeat(32), 'nope', `${TRACE_ID}0`]) {
      await expect(getOtelTrace(d1, { orgId: ORG_A, traceId })).rejects.toThrow('Invalid trace id')
    }

    const page = await listOtelSpans(d1, { orgId: ORG_A, limit: 1 })
    expect(page.items.map((span) => span.spanId)).toEqual([CHILD_SPAN_ID])
    const next = await listOtelSpans(d1, { orgId: ORG_A, limit: 1, cursor: page.nextCursor ?? '' })
    expect(next.items.map((span) => span.spanId)).toEqual([ROOT_SPAN_ID])
    await expect(listOtelSpans(d1, { orgId: ORG_A, cursor: 'e30' })).rejects.toThrow(
      'Invalid cursor',
    )

    const filtered = async (query: Parameters<typeof listOtelSpans>[1]) =>
      (await listOtelSpans(d1, query)).items.map((span) => span.spanId)
    expect(await filtered({ orgId: ORG_A, rootOnly: true })).toEqual([ROOT_SPAN_ID])
    expect(await filtered({ orgId: ORG_A, statusCode: 'error' })).toEqual([ROOT_SPAN_ID])
    expect(
      await filtered({ orgId: ORG_A, serviceName: 'checkout', deploymentEnvironment: 'staging' }),
    ).toHaveLength(2)
    // Millisecond bounds are inclusive: the root starts at …400123.456 ms, the child at …400130 ms.
    const rootMs = 1_765_454_400_123
    expect(await filtered({ orgId: ORG_A, fromMs: rootMs, toMs: rootMs })).toEqual([ROOT_SPAN_ID])
    expect(await filtered({ orgId: ORG_A, fromMs: rootMs + 1 })).toEqual([CHILD_SPAN_ID])
  })

  it('purges spans past each Organization retention window in bounded calls', async () => {
    const { d1, post } = await createTestEnv()
    await post(JSON.stringify(tracesJson), { org: ORG_A })
    await post(JSON.stringify(tracesJson), { org: ORG_B })
    await upsertOtelOrgSettings(d1, { orgId: ORG_B, retentionDays: 30, nowMs: T0 })
    const nowMs = T0 + 31 * DAY_MS
    expect(await purgeExpiredTraces(d1, { nowMs, limit: 1 })).toEqual({
      deletedSpans: 1,
      hasMore: true,
    })
    expect(await purgeExpiredTraces(d1, { nowMs })).toEqual({ deletedSpans: 1, hasMore: false })
    expect((await listOtelSpans(d1, { orgId: ORG_A })).items).toHaveLength(2)
    expect(await purgeExpiredTraces(d1, { orgId: ORG_A, nowMs: T0 + 91 * DAY_MS })).toEqual({
      deletedSpans: 2,
      hasMore: false,
    })
  })
})

describe('compatibility before the otel_traces set is applied', () => {
  it('keeps logs, metrics and their retention working, and stores no span', async () => {
    const sqlite = new Database(':memory:')
    onTestFinished(() => {
      sqlite.close()
    })
    for (const file of kitSchemaFiles()) {
      if (file !== '0041_otel_traces.sql') sqlite.exec(readKitSchemaSql(file))
    }
    const insertOrg = sqlite.prepare(
      "INSERT INTO organization (id, name, slug, created_at, status) VALUES (?, ?, ?, 0, 'active')",
    )
    for (const orgId of [ORG_A, ORG_B]) insertOrg.run(orgId, orgId, orgId)
    const d1 = createSqliteD1(sqlite)

    const legacy = await createTestEnv({ d1, traces: false })
    const logs = JSON.stringify(logsRequest([{}]))
    expect((await legacy.post(logs, { path: '/v1/logs' })).status).toBe(200)
    const metrics = metricsRequest([{ name: 'm', gauge: { dataPoints: [{ asInt: 1 }] } }])
    expect((await legacy.post(JSON.stringify(metrics), { path: '/v1/metrics' })).status).toBe(200)
    expect((await legacy.post(JSON.stringify(tracesJson))).status).toBe(404)
    expect((await listOtelEvents(d1, { orgId: ORG_A })).items).toHaveLength(1)
    expect((await listOtelMetrics(d1, { orgId: ORG_A })).items).toHaveLength(1)
    expect(await purgeExpiredTelemetry(d1, { nowMs: T0 })).toEqual({
      deletedEvents: 0,
      deletedMetrics: 0,
      hasMore: false,
    })

    // Opting in before the migration fails closed with an OTLP status and writes nothing.
    const early = await createTestEnv({ d1 })
    const res = await early.post(JSON.stringify(tracesJson))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ code: 13, message: 'Failed to store OTLP traces' })
  })
})
