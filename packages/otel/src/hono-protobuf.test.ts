import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { createOtelIngestApp } from './hono'
import { createOtelTestDb, logsRequest, ORG_A, str } from './otel.fixture'
import { logsJson, metricsJson, otlpProtobufBytes } from './otlp-protobuf.fixture'
import {
  createOtelIngestKey,
  listOtelEvents,
  listOtelIngestKeys,
  listOtelMetrics,
  upsertOtelOrgSettings,
} from './repos'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
type Signal = 'logs' | 'metrics'

async function createTestEnv(maxBatchRecords = 500, maxBodyBytes = 2048, captureContent = false) {
  const d1 = await createOtelTestDb()
  if (captureContent) {
    await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent, nowMs: T0 })
  }
  const app = createOtelIngestApp({ getDb: () => d1, maxBodyBytes, maxBatchRecords, now: () => T0 })
  const created = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k1', nowMs: T0 })
  const post = (signal: Signal, body: BodyInit, extra: Record<string, string> = {}) =>
    app.request(`/v1/${signal}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${created.plaintextKey}`,
        'content-type': 'application/x-protobuf',
        ...extra,
      },
      body,
    })
  const rows = async (signal: Signal) =>
    signal === 'logs'
      ? (await listOtelEvents(d1, { orgId: ORG_A })).items
      : (await listOtelMetrics(d1, { orgId: ORG_A })).items
  const lastUsedAt = async () =>
    (await listOtelIngestKeys(d1, ORG_A)).find((key) => key.id === created.key.id)?.lastUsedAt
  return { post, rows, lastUsedAt }
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function varint(value: number): number[] {
  const bytes: number[] = []
  let rest = value
  do {
    bytes.push((rest % 128) | (rest >= 128 ? 128 : 0))
    rest = Math.floor(rest / 128)
  } while (rest)
  return bytes
}

function field(number: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(
    Uint8Array.from(varint(number * 8 + 2)),
    Uint8Array.from(varint(bytes.length)),
    bytes,
  )
}

// Both Status and Export*PartialSuccess carry the code/count in tag 1 and the message in tag 2.
function codeAndText(code: number, text: string): Uint8Array<ArrayBuffer> {
  return concat(Uint8Array.of(0x08, ...varint(code)), field(2, new TextEncoder().encode(text)))
}

const binary = async (response: Response) => new Uint8Array(await response.arrayBuffer())
const normalized = (rows: readonly { id: string }[]) =>
  rows
    .map(({ id: _id, ...row }) => row)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

// Resource -> attribute -> AnyValue -> repeated ArrayValue/AnyValue pairs.
function tooDeep(): Uint8Array<ArrayBuffer> {
  let value = field(1, new TextEncoder().encode('leaf'))
  for (let i = 0; i < 70; i++) value = field(5, field(1, value))
  return field(1, field(1, field(1, field(2, value))))
}

// Scope.name is a string in both ResourceLogs and ResourceMetrics.
const invalidUtf8 = field(1, field(2, field(1, field(1, Uint8Array.of(0xff)))))

describe('OTLP protobuf HTTP ingest', () => {
  it('persists equivalent Codex counts and privacy over JSON and protobuf HTTP', async () => {
    const cases = [
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_token_count', '123'],
          ['output_token_count', '45'],
          ['cached_token_count', '67'],
        ],
        expected: { inputTokens: 123, outputTokens: 45, cacheReadTokens: 67 },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_tokens', '0'],
          ['input_token_count', '123'],
          ['output_token_count', '-1'],
          ['cached_token_count', 'token=synthetic-secret'],
        ],
        expected: { inputTokens: 0, outputTokens: null, cacheReadTokens: null },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_token_count', '1000000000000.00001'],
          ['output_token_count', '1e3'],
          ['cached_token_count', '0x10'],
        ],
        expected: { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_token_count', '1000000000000'],
          ['output_token_count', '00045'],
          ['cached_token_count', '0'],
        ],
        expected: { inputTokens: 1000000000000, outputTokens: 45, cacheReadTokens: 0 },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_token_count', `${' '.repeat(2035)}1000000000000.00001`],
          ['output_token_count', '12\0'],
          ['cached_token_count', '4'],
          ['cached_token_count', '5\0'],
        ],
        expected: { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.completed'],
          ['input_token_count', `${' '.repeat(2050)}25`],
          ['output_token_count', '1\0'],
          ['output_token_count', '7'],
          ['cached_token_count', ' 9 '],
        ],
        expected: { inputTokens: 25, outputTokens: 7, cacheReadTokens: 9 },
      },
      {
        attrs: [
          ['event.name', 'codex.sse_event'],
          ['event.kind', 'response.created'],
          ['input_token_count', '123'],
        ],
        expected: { inputTokens: null, outputTokens: null, cacheReadTokens: null },
      },
    ] as const
    const encoder = new TextEncoder()
    for (const captureContent of [false, true]) {
      for (const { attrs, expected } of cases) {
        const protoAttrs = attrs.map(([key, value]) =>
          field(
            6,
            concat(field(1, encoder.encode(key)), field(2, field(1, encoder.encode(value)))),
          ),
        )
        const request = field(1, field(2, field(2, concat(...protoAttrs))))
        const proto = await createTestEnv(500, 8192, captureContent)
        const json = await createTestEnv(500, 8192, captureContent)
        expect((await proto.post('logs', request)).status).toBe(200)
        expect(
          (
            await json.post(
              'logs',
              JSON.stringify(
                logsRequest([{ attributes: attrs.map(([key, value]) => str(key, value)) }]),
              ),
              { 'content-type': 'application/json' },
            )
          ).status,
        ).toBe(200)
        const actual = await proto.rows('logs')
        expect(actual).toMatchObject([expected])
        expect(normalized(actual)).toEqual(normalized(await json.rows('logs')))
        expect(JSON.stringify(actual)).not.toMatch(
          /input_token_count|output_token_count|cached_token_count|synthetic-secret/,
        )
      }
    }
  })

  it('uses the last known oneof case when singular messages merge and skips an unknown group', async () => {
    const env = await createTestEnv()
    const utf8 = new TextEncoder()
    const attribute = concat(
      field(1, utf8.encode('event.name')),
      field(2, Uint8Array.of(0x10, 0x01)),
      field(2, field(1, utf8.encode('merged.event'))),
    )
    const request = field(1, field(2, field(2, field(6, attribute))))
    // Unknown group 100 with a fixed32 field.
    const group = Uint8Array.of(0xa3, 0x06, 0x0d, 0, 0, 0, 0, 0xa4, 0x06)
    const response = await env.post('logs', concat(group, request))
    expect(response.status).toBe(200)
    expect(await env.rows('logs')).toMatchObject([{ eventName: 'merged.event' }])
  })

  it('uses protobuf Status for an unauthorized binary request', async () => {
    const { post, rows } = await createTestEnv()
    const response = await post('logs', otlpProtobufBytes('logs'), {
      authorization: 'Basic invalid',
    })
    expect(response.status).toBe(401)
    expect(response.headers.get('content-type')).toBe('application/x-protobuf')
    expect(await binary(response)).toEqual(codeAndText(16, 'Unauthorized'))
    expect(await rows('logs')).toEqual([])
  })

  for (const signal of ['logs', 'metrics'] as const) {
    it(`stores ${signal} equivalently to ProtoJSON, with content privacy`, async () => {
      // JSON can be larger than its equivalent protobuf; both requests use the same cap.
      const proto = await createTestEnv(500, 8192)
      const json = await createTestEnv(500, 8192)
      const protoResponse = await proto.post(signal, otlpProtobufBytes(signal))
      const jsonResponse = await json.post(
        signal,
        JSON.stringify(signal === 'logs' ? logsJson : metricsJson),
        {
          'content-type': 'application/json',
        },
      )
      expect(protoResponse.status).toBe(200)
      expect(protoResponse.headers.get('content-type')).toBe('application/x-protobuf')
      expect(await binary(protoResponse)).toEqual(new Uint8Array())
      expect(jsonResponse.status).toBe(200)
      expect(await jsonResponse.json()).toEqual({})
      expect(await proto.lastUsedAt()).toBe(T0)
      expect(await json.lastUsedAt()).toBe(T0)
      const actual = await proto.rows(signal)
      expect(actual).toHaveLength(signal === 'logs' ? 1 : 5)
      expect(normalized(actual)).toEqual(normalized(await json.rows(signal)))
      if (signal === 'logs') {
        expect(actual[0]).toMatchObject({ eventName: 'codex.tool_result', bodyText: null })
        expect(actual[0]?.attributes).not.toHaveProperty('prompt')
        expect(actual[0]?.attributes).not.toHaveProperty('context.api_key')
        expect(actual[0]?.attributes.error).toBe('[redacted]')
      }
    })

    it(`accepts gzip and an empty ${signal} request`, async () => {
      const env = await createTestEnv()
      const request = concat(otlpProtobufBytes(signal), field(100, Uint8Array.of(1, 2, 3)))
      const response = await env.post(signal, gzipSync(request), {
        'content-encoding': 'gzip',
      })
      expect(response.status).toBe(200)
      expect(await binary(response)).toEqual(new Uint8Array())
      expect(await env.rows(signal)).toHaveLength(signal === 'logs' ? 1 : 5)
      const empty = await env.post(signal, new Uint8Array())
      expect(empty.status).toBe(200)
      expect(await binary(empty)).toEqual(new Uint8Array())
      expect(await env.rows(signal)).toHaveLength(signal === 'logs' ? 1 : 5)
    })

    it(`rejects malformed ${signal} requests without writing their valid prefix`, async () => {
      const env = await createTestEnv()
      const prefix = otlpProtobufBytes(signal)
      const malformed = [
        Uint8Array.of(0x0a, 0x02, 0x12, 0x05), // embedded message crosses its parent boundary
        Uint8Array.of(0x08, 0x01), // wrong wire type for resource messages
        invalidUtf8,
        Uint8Array.from([0xa0, 0x06, ...Array(10).fill(0x80)]), // unterminated unknown-field varint
        tooDeep(),
      ]
      for (const suffix of malformed) {
        const response = await env.post(signal, concat(prefix, suffix))
        expect(response.status).toBe(400)
        expect(response.headers.get('content-type')).toBe('application/x-protobuf')
        expect(await binary(response)).toEqual(codeAndText(3, `Invalid OTLP ${signal} payload`))
        expect(await env.rows(signal)).toEqual([])
        expect(await env.lastUsedAt()).toBeNull()
      }
    })

    it(`enforces declared, compressed and decompressed ${signal} byte caps atomically`, async () => {
      const env = await createTestEnv()
      const prefix = otlpProtobufBytes(signal)
      // Unknown field 100 is a legal length-delimited bytes field; pad without altering records.
      const padded = (length: number) => concat(prefix, field(100, new Uint8Array(length)))
      const underCap = padded(2040 - prefix.length - 4)
      const stored = gzipSync(underCap, { level: 0 })
      const overCap = padded(4096 - prefix.length)
      const compressed = gzipSync(overCap)
      expect(underCap.length).toBeLessThanOrEqual(2048)
      expect(stored.length).toBeGreaterThan(2048)
      expect(overCap.length).toBeGreaterThan(2048)
      expect(compressed.length).toBeLessThanOrEqual(2048)
      for (const [body, headers] of [
        [prefix, { 'content-length': '2049' }],
        [overCap, {}],
        [stored, { 'content-encoding': 'gzip' }],
        [compressed, { 'content-encoding': 'gzip' }],
      ] as const) {
        const response = await env.post(signal, body, headers)
        expect(response.status).toBe(413)
        expect(await binary(response)).toEqual(
          codeAndText(8, 'Request body exceeds maximum allowed bytes'),
        )
        expect(await env.rows(signal)).toEqual([])
        expect(await env.lastUsedAt()).toBeNull()
      }
    })

    it(`reports ${signal} batch overflow in protobuf partial success`, async () => {
      const env = await createTestEnv(1)
      const input = otlpProtobufBytes(signal)
      const extraLogs = field(
        1,
        field(2, concat(...Array.from({ length: 129 }, () => Uint8Array.of(0x12, 0)))),
      )
      const response = await env.post(signal, signal === 'logs' ? concat(input, extraLogs) : input)
      expect(response.status).toBe(200)
      const partial =
        signal === 'logs'
          ? codeAndText(129, 'Batch limit (1) exceeded')
          : codeAndText(
              4,
              'Some metric data points were rejected (invalid value, unsupported data or batch limit)',
            )
      expect(await binary(response)).toEqual(field(1, partial))
      expect(await env.rows(signal)).toHaveLength(1)
    })
  }
})
