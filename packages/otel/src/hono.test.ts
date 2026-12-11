import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createOtelIngestApp } from './hono'
import {
  createOtelIngestKey,
  listOtelEvents,
  listOtelMetrics,
  revokeOtelIngestKey,
  upsertOtelOrgSettings,
} from './repos'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)

function createTestEnv() {
  const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished, {
    onBind: (count) => expect(count).toBeLessThanOrEqual(100),
  })
  const app = createOtelIngestApp({
    getDb: () => d1,
    maxBodyBytes: 2048,
    maxBatchRecords: 2,
    now: () => T0,
  })
  return { d1, app }
}

describe('createOtelIngestApp (Hono OTLP/HTTP JSON)', () => {
  it('rejects missing, malformed, sk_, and revoked credentials with 401 OTLP Status', async () => {
    const { d1, app } = createTestEnv()
    const created = await createOtelIngestKey(d1, { orgId: 'org-a', name: 'k1', nowMs: T0 })

    for (const authHeader of [
      undefined,
      'Basic abc',
      `Bearer sk_${'a'.repeat(48)}`,
      `Bearer otlp_${'0'.repeat(48)}`,
    ]) {
      const res = await app.request('/v1/logs', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: JSON.stringify({ resourceLogs: [] }),
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ code: 16, message: 'Unauthorized' })
    }

    await revokeOtelIngestKey(d1, { orgId: 'org-a', keyId: created.key.id, nowMs: T0 + 1 })
    const revokedRes = await app.request('/v1/logs', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.plaintextKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ resourceLogs: [] }),
    })
    expect(revokedRes.status).toBe(401)
  })

  it('enforces application/json, body byte cap (header & streaming), and payload validation', async () => {
    const { d1, app } = createTestEnv()
    const { plaintextKey } = await createOtelIngestKey(d1, {
      orgId: 'org-a',
      name: 'k1',
      nowMs: T0,
    })
    const auth = { authorization: `Bearer ${plaintextKey}` }

    // 415 on protobuf / text
    const wrongCt = await app.request('/v1/logs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/x-protobuf' },
      body: 'raw',
    })
    expect(wrongCt.status).toBe(415)

    // 413 when declared Content-Length exceeds cap
    const declaredTooBig = await app.request('/v1/logs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'content-length': '999999' },
      body: '{}',
    })
    expect(declaredTooBig.status).toBe(413)

    // 413 on actual body stream exceeding cap without Content-Length
    const hugeBody = JSON.stringify({ resourceLogs: [], pad: 'x'.repeat(4096) })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugeBody))
        controller.close()
      },
    })
    // Node/Undici requires `duplex` for a streamed body; lib.dom's RequestInit does not declare it.
    const streamedInit: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    }
    const streamedTooBig = await app.request(new Request('http://localhost/v1/logs', streamedInit))
    expect(streamedTooBig.status).toBe(413)

    // 400 on invalid JSON
    const badJson = await app.request('/v1/logs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(badJson.status).toBe(400)

    // 400 on valid JSON missing resourceLogs / resourceMetrics
    const badSchemaLogs = await app.request('/v1/logs', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ wrong: [] }),
    })
    expect(badSchemaLogs.status).toBe(400)

    const badSchemaMetrics = await app.request('/v1/metrics', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ wrong: [] }),
    })
    expect(badSchemaMetrics.status).toBe(400)
  })

  it('ingests /v1/logs and /v1/metrics into D1, enforces org privacy posture, and reports partialSuccess', async () => {
    const { d1, app } = createTestEnv()
    const { plaintextKey } = await createOtelIngestKey(d1, {
      orgId: 'org-a',
      name: 'k1',
      nowMs: T0,
    })
    const headers = {
      authorization: `Bearer ${plaintextKey}`,
      'content-type': 'application/json; charset=utf-8',
    }

    // Default captureContent=false strips prompt text; 3 records > maxBatchRecords(2) -> partialSuccess
    const logRes = await app.request('/v1/logs', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }],
            },
            scopeLogs: [
              {
                logRecords: [
                  {
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'user_prompt' } },
                      { key: 'command_name', value: { stringValue: '/brief' } },
                      { key: 'prompt', value: { stringValue: 'confidential text' } },
                    ],
                  },
                  {
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'tool_result' } },
                      { key: 'tool_parameters.skill_name', value: { stringValue: 'brief' } },
                    ],
                  },
                  {
                    attributes: [{ key: 'event.name', value: { stringValue: 'overflow' } }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(logRes.status).toBe(200)
    expect(await logRes.json()).toEqual({
      partialSuccess: {
        rejectedLogRecords: 1,
        errorMessage: 'Batch limit (2) exceeded',
      },
    })

    const storedEvents = await listOtelEvents(d1, { orgId: 'org-a' })
    expect(storedEvents.items).toHaveLength(2)
    const promptEvent = storedEvents.items.find((e) => e.eventName === 'user_prompt')
    expect(promptEvent?.commandName).toBe('/brief')
    expect(promptEvent?.attributes).not.toHaveProperty('prompt')

    // Opt-in captureContent=true retains prompt text on subsequent ingest
    await upsertOtelOrgSettings(d1, { orgId: 'org-a', captureContent: true, nowMs: T0 })
    const optInRes = await app.request('/v1/logs', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'user_prompt' } },
                      { key: 'prompt', value: { stringValue: 'retained text' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(optInRes.status).toBe(200)
    expect(await optInRes.json()).toEqual({})

    const afterOptIn = await listOtelEvents(d1, { orgId: 'org-a', eventName: 'user_prompt' })
    expect(afterOptIn.items.some((e) => e.attributes.prompt === 'retained text')).toBe(true)

    // /v1/metrics ingestion
    const metricRes = await app.request('/v1/metrics', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'claude_code.cost.usage',
                    unit: 'USD',
                    sum: { dataPoints: [{ asDouble: 0.25 }] },
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(metricRes.status).toBe(200)
    expect(await metricRes.json()).toEqual({})

    const storedMetrics = await listOtelMetrics(d1, { orgId: 'org-a' })
    expect(storedMetrics.items).toHaveLength(1)
    expect(storedMetrics.items[0]?.value).toBeCloseTo(0.25)
  })
})
