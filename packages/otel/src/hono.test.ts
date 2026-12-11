import { gzipSync } from 'node:zlib'
import type { KitD1Database } from '@kit/db'
import { describe, expect, it } from 'vitest'
import { createOtelIngestApp } from './hono'
import { createOtelTestDb, logsRequest, metricsRequest, ORG_A, str } from './otel.fixture'
import {
  createOtelIngestKey,
  listOtelEvents,
  listOtelMetrics,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)

async function createTestEnv(getDb?: (d1: KitD1Database) => KitD1Database) {
  const d1 = await createOtelTestDb()
  const app = createOtelIngestApp({
    getDb: () => (getDb ? getDb(d1) : d1),
    maxBodyBytes: 2048,
    maxBatchRecords: 2,
    now: () => T0,
  })
  const created = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k1', nowMs: T0 })
  const headers = {
    authorization: `Bearer ${created.plaintextKey}`,
    'content-type': 'application/json; charset=utf-8',
  }
  const post = (path: string, body: BodyInit, extra: Record<string, string> = {}) =>
    app.request(path, { method: 'POST', headers: { ...headers, ...extra }, body })
  return { d1, app, created, post }
}

describe('createOtelIngestApp authentication and transport', () => {
  it('rejects missing, malformed, sk_, unknown and revoked credentials with 401', async () => {
    const { d1, app, created, post } = await createTestEnv()
    for (const authorization of [
      undefined,
      'Basic abc',
      `Bearer sk_${'a'.repeat(48)}`,
      `Bearer otlp_${'0'.repeat(48)}`,
    ]) {
      const res = await app.request('/v1/logs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(authorization && { authorization }) },
        body: '{}',
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ code: 16, message: 'Unauthorized' })
    }
    await revokeOtelIngestKey(d1, { orgId: ORG_A, keyId: created.key.id, nowMs: T0 })
    expect((await post('/v1/logs', '{}')).status).toBe(401)
  })

  it('maps media type, encoding, size, depth and JSON errors to OTLP statuses', async () => {
    const { app, created, post } = await createTestEnv()
    const cases: [BodyInit, Record<string, string>, number][] = [
      ['raw', { 'content-type': 'application/octet-stream' }, 415],
      ['{}', { 'content-encoding': 'br' }, 415],
      ['{}', { 'content-length': '999999' }, 413],
      [gzipSync(JSON.stringify({ pad: 'x'.repeat(100_000) })), { 'content-encoding': 'gzip' }, 413],
      [new Uint8Array([1, 2, 3]), { 'content-encoding': 'gzip' }, 400],
      ['{not json', {}, 400],
      ['', {}, 400],
      [new Uint8Array([0xff, 0xfe]), {}, 400],
      [`${'['.repeat(65)}${']'.repeat(65)}`, {}, 400],
      [JSON.stringify({ resourceLogs: 'nope' }), {}, 400],
    ]
    for (const [body, extra, status] of cases) {
      const res = await post('/v1/logs', body, extra)
      expect(res.status).toBe(status)
      expect(await res.json()).toMatchObject({ code: expect.any(Number) })
    }

    const hugeBody = JSON.stringify({ pad: 'x'.repeat(4096) })
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugeBody))
        controller.close()
      },
    })
    // Node/Undici requires `duplex` for a streamed body; lib.dom's RequestInit does not declare it.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: streamed,
      duplex: 'half',
    }
    expect((await app.request(new Request('http://localhost/v1/logs', init))).status).toBe(413)
  })

  it('accepts gzip bodies and empty ProtoJSON requests on both signals', async () => {
    const { d1, post } = await createTestEnv()
    const gz = gzipSync(JSON.stringify(logsRequest([{ attributes: [str('event.name', 'gz')] }])))
    const res = await post('/v1/logs', gz, { 'content-encoding': 'gzip' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})
    expect((await listOtelEvents(d1, { orgId: ORG_A })).items.map((e) => e.eventName)).toEqual([
      'gz',
    ])
    expect((await post('/v1/logs', '{}')).status).toBe(200)
    expect((await post('/v1/metrics', '{}')).status).toBe(200)

    // Stored (level 0) gzip is larger than its content: only the received bytes exceed the cap.
    const stored = gzipSync(JSON.stringify({ pad: 'x'.repeat(2030) }), { level: 0 })
    expect(stored.byteLength).toBeGreaterThan(2048)
    expect((await post('/v1/logs', stored, { 'content-encoding': 'gzip' })).status).toBe(413)
  })
})

describe('createOtelIngestApp storage', () => {
  it('stores logs and metrics under the org privacy posture and reports partialSuccess', async () => {
    const { d1, post } = await createTestEnv()
    const records = [
      {
        attributes: [
          str('event.name', 'user_prompt'),
          str('command_name', '/brief'),
          str('prompt', 'secret'),
        ],
      },
      { attributes: [str('event.name', 'tool_result')] },
      { attributes: [str('event.name', 'overflow')] },
    ]
    const res = await post('/v1/logs', JSON.stringify(logsRequest(records)))
    expect(await res.json()).toEqual({
      partialSuccess: { rejectedLogRecords: 1, errorMessage: 'Batch limit (2) exceeded' },
    })
    const stored = (await listOtelEvents(d1, { orgId: ORG_A })).items
    expect(stored).toHaveLength(2)
    expect(stored.find((e) => e.eventName === 'user_prompt')?.attributes).not.toHaveProperty(
      'prompt',
    )

    await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent: true, nowMs: T0 })
    await post('/v1/logs', JSON.stringify(logsRequest([records[0]])))
    const prompts = await listOtelEvents(d1, { orgId: ORG_A, eventName: 'user_prompt' })
    expect(prompts.items.map((e) => e.attributes.prompt ?? null).sort()).toEqual([null, 'secret'])

    const metrics = metricsRequest([
      { name: 'cost', unit: 'USD', sum: { dataPoints: [{ asDouble: 0.25 }, { asInt: 'x' }] } },
    ])
    const metricRes = await post('/v1/metrics', JSON.stringify(metrics))
    expect(await metricRes.json()).toMatchObject({ partialSuccess: { rejectedDataPoints: 1 } })
    expect((await listOtelMetrics(d1, { orgId: ORG_A })).items.map((m) => m.value)).toEqual([0.25])
  })

  it('answers 401 and stores nothing when admission is lost during the upload', async () => {
    const revokeKey = (db: KitD1Database, keyId: string) =>
      revokeOtelIngestKey(db, { orgId: ORG_A, keyId })
    const suspendOrg = (db: KitD1Database) =>
      db.prepare("UPDATE organization SET status = 'suspended' WHERE id = ?").bind(ORG_A).run()
    for (const loseAdmission of [revokeKey, suspendOrg]) {
      let keyId = ''
      const { d1, post, created } = await createTestEnv((db) => ({
        ...db,
        batch: async (statements: unknown[]) => {
          await loseAdmission(db, keyId)
          return db.batch?.(statements)
        },
      }))
      keyId = created.key.id
      const res = await post('/v1/logs', JSON.stringify(logsRequest([{}])))
      expect(res.status).toBe(401)
      expect((await listOtelEvents(d1, { orgId: ORG_A })).items).toEqual([])
    }
  })

  it('answers gRPC INTERNAL when D1 fails during authentication or storage', async () => {
    const { post: failingAuth } = await createTestEnv((db) => ({
      ...db,
      prepare: () => {
        throw new Error('D1 unavailable')
      },
    }))
    for (const signal of ['logs', 'metrics']) {
      const res = await failingAuth(`/v1/${signal}`, '{}')
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ code: 13, message: `Failed to store OTLP ${signal}` })
    }

    const { post: failingWrite } = await createTestEnv((db) => ({
      ...db,
      batch: async () => {
        throw new Error('D1 unavailable')
      },
    }))
    const res = await failingWrite(
      '/v1/metrics',
      JSON.stringify(metricsRequest([{ name: 'm', gauge: { dataPoints: [{ asInt: 1 }] } }])),
    )
    expect(res.status).toBe(500)
  })
})
