import { describe, expect, it } from 'vitest'
import { createOtelIngestApp } from './hono'
import { createOtelTestDb, logsRequest, nanos, ORG_A, ORG_B, str } from './otel.fixture'
import { otlpProtobufBytes } from './otlp-protobuf.fixture'
import { createOtelIngestKey, listOtelEvents } from './repos'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const SPAN = '00f067aa0ba902b7'

async function createTestEnv(options: { maxAttributesBytes?: number } = {}) {
  const d1 = await createOtelTestDb()
  const app = createOtelIngestApp({
    ...options,
    getDb: () => d1,
    maxBodyBytes: 8192,
    maxBatchRecords: 20,
    now: () => T0,
  })
  const keys = {
    [ORG_A]: await createOtelIngestKey(d1, { orgId: ORG_A, name: 'a', nowMs: T0 }),
    [ORG_B]: await createOtelIngestKey(d1, { orgId: ORG_B, name: 'b', nowMs: T0 }),
  }
  const post = (org: string, body: BodyInit, contentType = 'application/json') =>
    app.request('/v1/logs', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${keys[org as keyof typeof keys].plaintextKey}`,
        'content-type': contentType,
      },
      body,
    })
  const exception = (ids: Record<string, unknown>, success = false) => ({
    timeUnixNano: nanos(T0),
    eventName: 'kit.exception',
    severityText: 'ERROR',
    attributes: [str('error.type', 'TypeError'), { key: 'success', value: { boolValue: success } }],
    ...ids,
  })
  return { d1, post, exception }
}

describe('persisted trace link of log records', () => {
  it('finds a kit.exception by the traceId of its OTLP JSON record', async () => {
    const { d1, post, exception } = await createTestEnv()
    const res = await post(
      ORG_A,
      JSON.stringify(logsRequest([exception({ traceId: TRACE, spanId: SPAN })])),
    )
    expect(res.status).toBe(200)

    const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
    expect(items).toHaveLength(1)
    expect(items[0]!.eventName).toBe('kit.exception')
    expect(items[0]!.attributes).toMatchObject({ trace_id: TRACE, span_id: SPAN })
  })

  it('matches an uppercase query id and normalizes stored ids to lowercase', async () => {
    const { d1, post, exception } = await createTestEnv()
    await post(
      ORG_A,
      JSON.stringify(
        logsRequest([exception({ traceId: TRACE.toUpperCase(), spanId: SPAN.toUpperCase() })]),
      ),
    )
    const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE.toUpperCase() })
    expect(items).toHaveLength(1)
    expect(items[0]!.attributes).toMatchObject({ trace_id: TRACE, span_id: SPAN })
  })

  it('returns only the records of the requested trace', async () => {
    const { d1, post, exception } = await createTestEnv()
    const other = 'a'.repeat(32)
    await post(
      ORG_A,
      JSON.stringify(
        logsRequest([
          exception({ traceId: TRACE, spanId: SPAN }),
          exception({ traceId: other, spanId: SPAN }),
          exception({}),
        ]),
      ),
    )
    expect((await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })).items).toHaveLength(1)
    expect((await listOtelEvents(d1, { orgId: ORG_A, traceId: other })).items).toHaveLength(1)
    expect((await listOtelEvents(d1, { orgId: ORG_A })).items).toHaveLength(3)
  })

  it('keeps the trace link first when a tight attribute cap truncates the record', async () => {
    const { d1, post, exception } = await createTestEnv({ maxAttributesBytes: 100 })
    const res = await post(
      ORG_A,
      JSON.stringify(logsRequest([exception({ traceId: TRACE, spanId: SPAN })])),
    )
    expect(res.status).toBe(200)
    const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
    expect(items).toHaveLength(1)
    expect(items[0]!.attributes).toMatchObject({ trace_id: TRACE, span_id: SPAN, _truncated: true })
  })

  it.each([
    [80, { trace_id: TRACE, span_id: SPAN }],
    [76, { trace_id: TRACE, span_id: SPAN }],
    [64, { trace_id: TRACE }],
    [47, { trace_id: TRACE }],
  ])(
    'keeps the ids that fit ahead of the truncation marker at a %i-byte cap',
    async (cap, kept) => {
      const { d1, post, exception } = await createTestEnv({ maxAttributesBytes: cap })
      await post(ORG_A, JSON.stringify(logsRequest([exception({ traceId: TRACE, spanId: SPAN })])))
      const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
      expect(items).toHaveLength(1)
      expect(items[0]!.attributes).toEqual(kept)
    },
  )

  it('does not leak the trace across Organizations', async () => {
    const { d1, post, exception } = await createTestEnv()
    await post(ORG_A, JSON.stringify(logsRequest([exception({ traceId: TRACE, spanId: SPAN })])))
    expect((await listOtelEvents(d1, { orgId: ORG_B, traceId: TRACE })).items).toEqual([])
    await post(ORG_B, JSON.stringify(logsRequest([exception({ traceId: TRACE, spanId: SPAN })])))
    const a = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
    const b = await listOtelEvents(d1, { orgId: ORG_B, traceId: TRACE })
    expect(a.items).toHaveLength(1)
    expect(b.items).toHaveLength(1)
    expect(a.items[0]!.id).not.toBe(b.items[0]!.id)
  })

  it('throws a validation error for an invalid traceId filter', async () => {
    const { d1 } = await createTestEnv()
    for (const traceId of [
      '',
      'nope',
      TRACE.slice(1),
      `${TRACE}0`,
      '0'.repeat(32),
      'g'.repeat(32),
    ]) {
      await expect(listOtelEvents(d1, { orgId: ORG_A, traceId })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
    }
  })

  it.each([
    ['zero trace id', { traceId: '0'.repeat(32), spanId: SPAN }, 200, 1],
    ['short trace id', { traceId: TRACE.slice(2), spanId: SPAN }, 200, 1],
    ['non hex trace id', { traceId: 'z'.repeat(32), spanId: SPAN }, 200, 1],
    ['non string trace id', { traceId: 12, spanId: SPAN }, 400, 0],
  ])('stores no trace link for a %s', async (_name, ids, status, saved) => {
    const { d1, post, exception } = await createTestEnv()
    const res = await post(ORG_A, JSON.stringify(logsRequest([exception(ids)])))
    expect(res.status).toBe(status)
    const { items } = await listOtelEvents(d1, { orgId: ORG_A })
    expect(items).toHaveLength(saved)
    for (const item of items) {
      expect(item.eventName).toBe('kit.exception')
      expect(item.attributes).not.toHaveProperty('trace_id')
      expect(item.attributes).not.toHaveProperty('span_id')
    }
  })

  it('keeps the trace id but not a zero or malformed span id', async () => {
    const { d1, post, exception } = await createTestEnv()
    await post(
      ORG_A,
      JSON.stringify(
        logsRequest([
          exception({ traceId: TRACE, spanId: '0'.repeat(16) }),
          exception({ traceId: TRACE, spanId: 'xyz' }),
          exception({ traceId: TRACE }),
        ]),
      ),
    )
    const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
    expect(items).toHaveLength(3)
    for (const item of items) {
      expect(item.attributes).toMatchObject({ trace_id: TRACE })
      expect(item.attributes).not.toHaveProperty('span_id')
    }
  })

  it('a client attribute named trace_id cannot override the record trace link', async () => {
    const { d1, post, exception } = await createTestEnv()
    const forged = 'b'.repeat(32)
    await post(
      ORG_A,
      JSON.stringify(
        logsRequest([
          {
            ...exception({ traceId: TRACE, spanId: SPAN }),
            attributes: [str('trace_id', forged), str('span_id', 'c'.repeat(16))],
          },
        ]),
      ),
    )
    expect((await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })).items).toHaveLength(1)
    expect((await listOtelEvents(d1, { orgId: ORG_A, traceId: forged })).items).toHaveLength(0)
  })

  it('reads the trace link of protobuf log records from fields 9 and 10', async () => {
    const { d1, post } = await createTestEnv()
    const res = await post(ORG_A, otlpProtobufBytes('logs'), 'application/x-protobuf')
    expect(res.status).toBe(200)
    const traceId = '000102030405060708090a0b0c0d0e0f'
    const { items } = await listOtelEvents(d1, { orgId: ORG_A, traceId })
    expect(items).toHaveLength(1)
    expect(items[0]!.attributes).toMatchObject({ trace_id: traceId, span_id: '0001020304050607' })
    expect((await listOtelEvents(d1, { orgId: ORG_B, traceId })).items).toEqual([])
  })
})
