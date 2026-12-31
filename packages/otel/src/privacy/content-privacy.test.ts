import { describe, expect, it } from 'vitest'
import { createOtelIngestApp } from '../hono'
import { createOtelTestDb, logsRequest, metricsRequest, nanos, ORG_A, str } from '../otel.fixture'
import { parseOtlpLogsRequest } from '../otlp-parser'
import { concat, field } from '../otlp-protobuf.fixture'
import {
  createOtelIngestKey,
  getOtelSummary,
  listOtelEvents,
  listOtelMetrics,
  upsertOtelOrgSettings,
} from '../repos'
import { type OtlpAnyValueInput, type OtlpKeyValueInput, sanitizeAttributes } from '../sanitize'
import { defineTextMetadata, type TextMetadata, type TextMetadataRule } from './text-metadata'
import { withholdContent } from './withhold-content'

const T0 = Date.UTC(2026, 11, 11, 14, 0, 0)
/** Synthetic content: no stored column may hold it while capture is off. */
const TEXT = 'canary excerpt of a prompt'
const utf8 = new TextEncoder()

function wireValue(value: OtlpAnyValueInput): Uint8Array {
  if (value.kvlistValue) return field(6, wireAttributes(1, value.kvlistValue.values ?? []))
  if (value.arrayValue) {
    return field(5, concat(...(value.arrayValue.values ?? []).map((v) => field(1, wireValue(v)))))
  }
  if (typeof value.boolValue === 'boolean') return Uint8Array.of(0x10, value.boolValue ? 1 : 0)
  return field(1, utf8.encode(value.stringValue ?? ''))
}

function wireAttributes(tag: number, attributes: readonly OtlpKeyValueInput[]): Uint8Array {
  return concat(
    ...attributes.map(({ key, value }) =>
      field(tag, concat(field(1, utf8.encode(key)), field(2, wireValue(value ?? {})))),
    ),
  )
}

const kvlist = (key: string, values: OtlpKeyValueInput[]): OtlpKeyValueInput => ({
  key,
  value: { kvlistValue: { values } },
})

const RESOURCE = [str('service.name', 'agent'), str('errorMessage', TEXT)]
const RECORDS: OtlpKeyValueInput[][] = [
  [str('event.name', 'api_error'), str('error', TEXT)],
  [str('event.name', 'api_error'), str('error.message', TEXT)],
  [str('event.name', 'api_error'), str('error_message', TEXT)],
  [
    str('event.name', 'tool_result'),
    str('session.id', 'session-a'),
    str('success', 'false'),
    str('duration_ms', '12'),
    str('error_type', 'ShellError'),
    str('skill.name', 'brief'),
    str('mcp_server_name', 'docs'),
    str('exception.message', TEXT),
    str('stack', TEXT),
    kvlist('context', [
      str('errorMessage', TEXT),
      str('command', TEXT),
      str('region', 'local'),
      { key: 'error', value: { boolValue: true } },
    ]),
    {
      key: 'attempts',
      value: { arrayValue: { values: [{ kvlistValue: { values: [str('error', TEXT)] } }] } },
    },
    str('details', JSON.stringify({ error: { note: TEXT }, code: 429 })),
  ],
  [str('event.name', 'api_request_body'), str('body', TEXT), str('body_length', '26')],
  [str('event.name', 'shell'), str('vendor.some_agent.shell.command', TEXT)],
  [str('event.name', 'user_prompt'), str('error', ' '), str('command_name', 'compact')],
]

/** Attributes as a row stores them with capture off, away from its byte caps. */
function stored(raw: Record<string, unknown>, declared?: TextMetadata): Record<string, unknown> {
  const known = sanitizeAttributes(raw, { captureContent: false })
  return JSON.parse(withholdContent(JSON.stringify(known), declared))
}

const labels = (count: number, size: number, prefix = 'k') =>
  Array.from({ length: count }, (_, i) =>
    str(`${prefix}${String(i).padStart(2, '0')}`, 'v'.repeat(size)),
  )

async function ingest(format: 'json' | 'protobuf', captureContent: boolean) {
  const d1 = await createOtelTestDb()
  await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent, nowMs: T0 })
  const app = createOtelIngestApp({ getDb: () => d1, now: () => T0 })
  const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
  const post = async (path: string, type: string, body: BodyInit) => {
    const headers = { authorization: `Bearer ${plaintextKey}`, 'content-type': type }
    expect((await app.request(path, { method: 'POST', headers, body })).status).toBe(200)
  }
  if (format === 'json') {
    const records = RECORDS.map((attributes) => ({ attributes, body: { stringValue: TEXT } }))
    await post('/v1/logs', 'application/json', JSON.stringify(logsRequest(records, RESOURCE)))
  } else {
    const body = field(5, field(1, utf8.encode(TEXT)))
    const records = RECORDS.map((attrs) => field(2, concat(body, wireAttributes(6, attrs))))
    const wire = field(
      1,
      concat(field(1, wireAttributes(1, RESOURCE)), field(2, concat(...records))),
    )
    await post('/v1/logs', 'application/x-protobuf', wire)
  }
  const rows = await d1.prepare('SELECT * FROM otel_events').bind().all()
  const events = (await listOtelEvents(d1, { orgId: ORG_A })).items
  const summary = await getOtelSummary(d1, { orgId: ORG_A, fromMs: T0 - 1, toMs: T0 + 1 })
  return { d1, post, raw: JSON.stringify(rows), events, summary }
}

describe('content privacy of stored telemetry', () => {
  for (const format of ['json', 'protobuf'] as const) {
    it(`stores no error, body or command text from ${format} logs while capture is off`, async () => {
      const { raw, events, summary } = await ingest(format, false)
      expect(events).toHaveLength(RECORDS.length)
      expect(raw).not.toContain('canary')

      const apiErrors = events.filter((event) => event.eventName === 'api_error')
      expect(apiErrors.map((event) => event.errorMessage)).toEqual(Array(3).fill('[redacted]'))
      const tool = events.find((event) => event.eventName === 'tool_result')
      expect(tool).toMatchObject({
        sessionId: 'session-a',
        success: false,
        durationMs: 12,
        errorType: 'ShellError',
        errorMessage: null,
        skillName: 'brief',
        mcpServer: 'docs',
      })
      expect(tool?.attributes).toMatchObject({
        errorMessage: '[redacted]',
        'exception.message': '[redacted]',
        stack: '[redacted]',
        context: { errorMessage: '[redacted]', error: true },
        attempts: [{ error: '[redacted]' }],
        details: { error: { note: '[redacted]' }, code: 429 },
      })
      const body = events.find((event) => event.eventName === 'api_request_body')
      expect(body?.attributes).toMatchObject({ body_length: '26' })
      // Error text on the resource is masked, without making its other events errors.
      expect(body?.errorMessage).toBeNull()
      expect(events.find((event) => event.eventName === 'user_prompt')).toMatchObject({
        errorMessage: null,
        commandName: 'compact',
      })
      expect(summary.totals).toMatchObject({ events: RECORDS.length, errors: 4 })
    })

    it(`keeps text and the same error count from ${format} logs while capture is on`, async () => {
      const { events, summary } = await ingest(format, true)
      const apiErrors = events.filter((event) => event.eventName === 'api_error')
      expect(apiErrors.map((event) => event.errorMessage)).toEqual(Array(3).fill(TEXT))
      const tool = events.find((event) => event.eventName === 'tool_result')
      expect(tool?.attributes).toMatchObject({
        errorMessage: TEXT,
        stack: TEXT,
        context: { command: TEXT, error: true },
        details: { error: { note: TEXT } },
      })
      const shell = events.find((event) => event.eventName === 'shell')
      expect(shell?.attributes).toHaveProperty(['vendor.some_agent.shell.command'], TEXT)
      expect(shell?.bodyText).toBe(TEXT)
      expect(summary.totals).toMatchObject({ events: RECORDS.length, errors: 4 })
    })
  }

  // Explicit `eventName`, attributes, then the event name stored with capture off and on.
  const NAMED: [string | null, OtlpKeyValueInput[], string, string][] = [
    [null, [str('name', TEXT)], 'log', TEXT],
    // Its first 256 characters alone would pass as a number.
    [null, [str('name', `${'0'.repeat(256)} canary`)], 'log', '0'.repeat(256)],
    [null, [str('name', `sk_${'b'.repeat(20)}`)], 'log', '[redacted]'],
    ['event src/canary.rs:42', [str('name', TEXT)], 'log', TEXT],
    ['event src/canary.rs:42', [str('name', 'job.done')], 'job.done', 'job.done'],
    [null, [str('name', 'job.done')], 'job.done', 'job.done'],
    [null, [str('name', TEXT), str('event.name', 'from attr')], 'from attr', 'from attr'],
    ['from record', [str('event.name', 'no'), str('name', TEXT)], 'from record', 'from record'],
    [null, [str('name', ' 12 ')], '12', '12'],
    [null, [{ key: 'name', value: { boolValue: true } }], 'log', 'body.name'],
    [null, [], 'log', 'body.name'],
    // A refused name changes no other column: Codex counters stay.
    [
      null,
      [
        str('name', ' codex.sse_event '),
        str('event.kind', 'response.completed'),
        str('input_token_count', '123'),
        str('output_token_count', '45'),
        str('cached_token_count', '67'),
      ],
      'log',
      'codex.sse_event',
    ],
  ]

  for (const format of ['json', 'protobuf'] as const) {
    it(`names ${format} log events from \`name\` only when its rule keeps the text`, async () => {
      for (const captureContent of [false, true]) {
        const d1 = await createOtelTestDb()
        await upsertOtelOrgSettings(d1, { orgId: ORG_A, captureContent, nowMs: T0 })
        const seen: string[] = []
        const app = createOtelIngestApp({
          getDb: () => d1,
          now: () => T0,
          select: { logs: (record) => seen.push(record.eventName) > 0 },
        })
        const key = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
        const body =
          format === 'json'
            ? JSON.stringify(
                logsRequest(
                  NAMED.map(([eventName, attributes]) => ({
                    eventName,
                    attributes,
                    body: { stringValue: 'body.name' },
                  })),
                ),
              )
            : field(
                1,
                field(
                  2,
                  concat(
                    ...NAMED.map(([eventName, attributes]) =>
                      field(
                        2,
                        concat(
                          field(5, field(1, utf8.encode('body.name'))),
                          wireAttributes(6, attributes),
                          field(12, utf8.encode(eventName ?? '')),
                        ),
                      ),
                    ),
                  ),
                ),
              )
        const response = await app.request('/v1/logs', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key.plaintextKey}`,
            'content-type': format === 'json' ? 'application/json' : 'application/x-protobuf',
          },
          body,
        })
        expect(response.status).toBe(200)

        const expected = NAMED.map(([, , off, on]) => (captureContent ? on : off))
        expect(seen).toEqual(expected)
        const { items } = await listOtelEvents(d1, { orgId: ORG_A })
        expect(items.map((event) => event.eventName).sort()).toEqual([...expected].sort())
        const { totals } = await getOtelSummary(d1, { orgId: ORG_A, fromMs: T0 - 1, toMs: T0 + 1 })
        expect(totals).toMatchObject({ inputTokens: 123, outputTokens: 45, cacheReadTokens: 67 })
        if (captureContent) continue
        const rows = await d1.prepare('SELECT * FROM otel_events').bind().all()
        expect(JSON.stringify(rows)).not.toContain('canary')
        expect(items.filter((event) => event.attributes.name === '[redacted]')).toHaveLength(7)
      }
    })
  }

  it('applies the same rules to metric points', async () => {
    const { d1, post } = await ingest('json', false)
    const point = {
      timeUnixNano: nanos(T0),
      asInt: '3',
      attributes: [str('error', TEXT), str('shell.command', TEXT), str('error.type', 'Timeout')],
    }
    await post(
      '/v1/metrics',
      'application/json',
      JSON.stringify(metricsRequest([{ name: 'calls', gauge: { dataPoints: [point] } }])),
    )
    const [metric] = (await listOtelMetrics(d1, { orgId: ORG_A })).items
    expect(metric?.value).toBe(3)
    expect(metric?.attributes).toEqual({ error: '[redacted]', 'error.type': 'Timeout' })
  })

  it('keeps the types and codes of structured errors and masks their text', async () => {
    const error = { type: 'TimeoutError', code: 504, message: TEXT, causes: [TEXT], status: 'x' }
    const masked = { ...error, message: '[redacted]', causes: ['[redacted]'] }
    for (const key of ['error', 'exception', 'errorMessage']) {
      expect(stored({ [key]: error })).toEqual({ [key]: masked })
    }
    expect(JSON.stringify(stored({ error: { type: { note: TEXT } } }))).not.toContain(TEXT)
  })

  it('stores no text under an unrecognized name, whatever its form or depth', () => {
    const nested = JSON.stringify({ data: JSON.stringify({ prompt: TEXT }) })
    const texts = [
      TEXT,
      `{"errorMessage ":"${TEXT}"}`,
      `{"step":{"prompt":"${TEXT}"},"step":"ok"}`,
      `{"api_key\\f":"${TEXT}"}`,
      `["{\\"prompt\\"\\u003a\\"${TEXT}`,
      `[NaN,{"prompt":"${TEXT}"}]`,
      ...Array.from({ length: nested.length }, (_, end) => nested.slice(0, end + 1)),
    ]
    for (const text of texts) {
      const attributes = [
        str('note', text),
        str('details', JSON.stringify({ attempt: text, deep: [{ note: text }, [text]] })),
        { key: 'notes', value: { arrayValue: { values: [{ stringValue: text }] } } },
        kvlist('context', [str('note', text), str('status', text)]),
        str('error', JSON.stringify({ note: text, code: 504 })),
      ]
      const options = { orgId: ORG_A, receivedAt: T0, captureContent: false }
      const { events } = parseOtlpLogsRequest(logsRequest([{ attributes }], attributes), options)
      expect(events[0]?.attributesJson).not.toMatch(/canary|prompt|data/)
      expect(JSON.parse(events[0]?.attributesJson ?? '')).toMatchObject({ error: { code: 504 } })
    }
  })

  it('keeps the attributes that columns repeat, and numbers and flags sent as text', () => {
    const kept = {
      'service.name': 'agent',
      'user.email': 'a@example.test',
      'user.account_uuid': 'u-1',
      'session.id': 's 1',
      model: 'model-x[1m]',
      tool_name: 'Bash "quoted"',
      skill_name: 'brief',
      error_type: 'Rate limited: {retry}',
      'deployment.environment.name': '["tier":blue]',
      'kit.fingerprint': 'f1',
      'kit.runtime': 'server',
      type: 'input',
      status: 'error',
      status_code: '429',
      'http.route': '/users/{id}',
      'duration.ms': '.5',
      input_tokens: '0x10',
      retries: ' -1.5e3 ',
      padded: ' false ',
      error: { code: '-32601', type: 'Timeout' },
      duration_ms: '12.5',
      cost_usd: '1e-3',
      success: 'false',
      attempts: 2,
      usage: { input_tokens: 3, cached: true },
    }
    expect(stored({ ...kept, status_text: 'free words' })).toEqual(kept)
  })

  it('does not take encoded text for a number', () => {
    const encoded = '0x63616e617279'
    const long = '1'.repeat(41)
    expect(stored({ note: encoded, octal: '0o17', bits: '0b11', long })).toEqual({})
    expect(stored({ list: [encoded, '7'] })).toEqual({ list: ['7'] })
    // Inside an error, only recognized names keep text, numbers included.
    const error = {
      message: encoded,
      note: '42',
      causes: ['42'],
      code: '-32601',
      status_code: '504',
    }
    expect(stored({ error })).toEqual({
      error: { ...error, message: '[redacted]', note: '[r', causes: ['[r'] },
    })
  })

  it('keeps declared text that fits its rule, and marks any other value under those names', () => {
    const declared = defineTextMetadata({
      'app.profile': 'identifier',
      'app.mode': ['sync', 'in review'],
      'app.models': { list: 'identifier' },
      'app.reasons': { list: ['no_price', 'no_usage'] },
    })
    const fits = {
      'app.profile': 'reviewer-2',
      'app.mode': 'in review',
      'app.models': 'model-a, vendor/model-b[1m]',
      'app.reasons': 'no_price,no_usage',
      nested: { 'app.profile': 'x' },
    }
    expect(stored(fits, declared)).toEqual(fits)
    expect(stored(fits)).toEqual({})
    const names = Object.keys(fits).filter((key) => key !== 'nested')
    const all = (value: unknown) => Object.fromEntries(names.map((key) => [key, value]))
    for (const text of [TEXT, '{"prompt":"x"}', '["a"]', 'a, b c', 'a\nb', 'x'.repeat(193)]) {
      expect(stored(all(text), declared)).toEqual(all('[redacted]'.slice(0, text.length)))
    }
    for (const value of [[{ note: TEXT }], { note: TEXT }, [TEXT], { n: 1 }, [], {}, '']) {
      const marked = JSON.stringify(stored(all(value), declared))
      expect(Object.keys(JSON.parse(marked))).toEqual(names)
      expect(marked).not.toContain('canary')
      expect(marked.length).toBeLessThanOrEqual(JSON.stringify(all(value)).length)
    }
    // Absent stays absent.
    expect(stored({ other: TEXT }, declared)).toEqual({})
  })

  it('lets a selection rule refuse a declared attribute whose value was not accepted', async () => {
    const d1 = await createOtelTestDb()
    const isDigest = (value: unknown) => value === undefined || /^[0-9a-f]{8}$/.test(String(value))
    const app = createOtelIngestApp({
      getDb: () => d1,
      now: () => T0,
      textMetadata: defineTextMetadata({ 'app.request': 'identifier' }),
      select: { logs: (row) => isDigest(JSON.parse(row.attributesJson)['app.request']) },
    })
    const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
    const records = [undefined, '0a1b2c3d', 'has two words', 'other'].map((value, i) => ({
      attributes: [
        str('event.name', `e${i}`),
        ...(value === undefined ? [] : [str('app.request', value)]),
      ],
    }))
    const response = await app.request('/v1/logs', {
      method: 'POST',
      headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(logsRequest(records, RESOURCE)),
    })
    expect(response.status).toBe(200)
    const { items } = await listOtelEvents(d1, { orgId: ORG_A })
    expect(items.map((event) => event.eventName).sort()).toEqual(['e0', 'e1'])
  })

  it('refuses declarations that could store content, credentials or error text', () => {
    for (const name of [
      'prompt',
      'Tool_Output',
      'vendor.response',
      'http.request.body',
      'vendor.shell.command',
      'gen_ai.input.messages',
      'api_key',
      'app.token:count',
      'error',
      'exception.message',
      'stack_trace',
      ' padded',
      '',
      'n'.repeat(257),
      'service.name',
      'Model',
    ]) {
      expect(() => defineTextMetadata({ [name]: 'identifier' }), name).toThrow(TypeError)
    }
    for (const rule of [
      [],
      [''],
      ['x'.repeat(129)],
      'text',
      { list: [] },
      null,
      { list: { list: [] } },
    ]) {
      const declared = { 'app.mode': rule as unknown as TextMetadataRule }
      expect(() => defineTextMetadata(declared), JSON.stringify(rule)).toThrow(TypeError)
    }
  })

  it('drops the standard generative AI message and tool call attributes', () => {
    for (const key of [
      'gen_ai.input.messages',
      'gen_ai.output.messages',
      'gen_ai.system_instructions',
      'gen_ai.tool.call.arguments',
      'gen_ai.tool.call.result',
    ]) {
      expect(stored({ [key]: TEXT })).toEqual({})
    }
  })

  it('keeps the same recognized attributes in both capture modes at every byte cap', () => {
    const environment = (size: number) => str('deployment.environment.name', 'e'.repeat(size))
    const attempt = (data: Record<string, unknown>) =>
      str('details', JSON.stringify({ attempt: JSON.stringify(data) }))
    const rows = [
      {
        resource: [environment(10), str('error', 'x'), ...labels(49, 31)],
        attributes: [str('errorMessage', 'x'), str('command', TEXT), str('kit.runtime', 'server')],
        caps: [60, 2300],
      },
      // The room a shrunk or removed resource value leaves must not admit another member.
      ...[
        attempt({ id: 'i'.repeat(39), prompt: 'x' }),
        str('process.command_line', 'x'.repeat(60)),
      ].map((filtered) => ({
        resource: [
          str('service.name', 'agent'),
          ...labels(21, 80, 'r'),
          str('raa', 'v'.repeat(20)),
          str('rzz', 'v'.repeat(91)),
          filtered,
        ],
        attributes: [...labels(100, 133), environment(120)],
        caps: [15_800, 16_800],
      })),
      // Only the trace link pushes this row over its cap.
      {
        resource: [],
        attributes: [
          ...labels(7, 2031),
          environment(2006),
          attempt({ id: 'i'.repeat(2015), prompt: 'x' }),
        ],
        caps: [16_200, 16_600],
      },
    ]
    // Custom labels are never stored: only recognized attributes can be displaced.
    const recognized = [
      'service.name',
      'deployment.environment.name',
      'kit.runtime',
      'trace_id',
      '_truncated',
    ]
    for (const { resource, attributes, caps } of rows) {
      const [from = 0, to = 0] = caps
      const request = logsRequest([{ attributes, traceId: 'a'.repeat(32) }], resource)
      const keys = (captureContent: boolean, maxAttributesBytes: number) => {
        const options = { orgId: ORG_A, receivedAt: T0, captureContent, maxAttributesBytes }
        const json = parseOtlpLogsRequest(request, options).events[0]?.attributesJson ?? ''
        expect(utf8.encode(json).length).toBeLessThanOrEqual(maxAttributesBytes)
        return Object.keys(JSON.parse(json)).filter((key) => recognized.includes(key))
      }
      for (let cap = from; cap <= to; cap += 7) expect(keys(false, cap)).toEqual(keys(true, cap))
      expect(keys(false, 16_384)).toEqual(keys(true, 16_384))
    }
  })

  it('keeps the environment of metric points and losses when filtering shrinks a value', async () => {
    const environment = str('deployment.environment.name', 'production')
    // Each group fills the resource budget exactly, before the filtered value.
    const cases = [
      [
        ...labels(49, 31),
        str('kzz', 'v'.repeat(13)),
        str('details', JSON.stringify({ data: `{"prompt":"${TEXT}"}` })),
      ],
      [
        ...labels(48, 32),
        str('kzz', 'v'.repeat(5)),
        str('worker.backend.io.exception.message', '\u20ac'),
      ],
      [
        ...labels(48, 32),
        str('kzz', 'v'.repeat(5)),
        str('worker.backend.io.exception.message', TEXT),
      ],
    ]
    for (const extra of cases) {
      const d1 = await createOtelTestDb()
      const app = createOtelIngestApp({ getDb: () => d1, now: () => T0, maxBatchRecords: 1 })
      const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
      const dataPoints = [1, 2].map((asInt) => ({ timeUnixNano: nanos(T0), asInt }))
      const [group] = metricsRequest([{ name: 'calls', gauge: { dataPoints } }]).resourceMetrics
      const attributes = [str('service.name', 'agent'), environment, ...extra]
      const response = await app.request('/v1/metrics', {
        method: 'POST',
        headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ resourceMetrics: [{ ...group, resource: { attributes } }] }),
      })
      expect(response.status).toBe(200)
      const [metric] = (await listOtelMetrics(d1, { orgId: ORG_A })).items
      expect(metric?.attributes['deployment.environment.name']).toBe('production')
      const loss = await d1.prepare('SELECT environment FROM otel_metric_losses').bind().first()
      expect(loss).toEqual({ environment: 'production' })
    }
  })

  it('separates error text and command lines from structured signals by key', () => {
    for (const key of [
      'error',
      ' Error ',
      'tool.error',
      'errorMessage',
      'exception',
      'exception.stacktrace',
      'error.stack',
      'stack_trace',
    ]) {
      expect(stored({ [key]: TEXT })).toEqual({ [key.trim()]: '[redacted]' })
      expect(stored({ [key]: '' })).toEqual({ [key.trim()]: '' })
    }
    for (const key of ['command', 'process.command_line', 'bash_command', 'http.request.body']) {
      expect(stored({ [key]: TEXT })).toEqual({})
    }
    const signals = {
      error: false,
      'tool.error': 2,
      error_code: 'ECONNRESET',
      error_name: 'TypeError',
      error_class: 'api_timeout',
      error_count: '0',
      is_error: 'true',
      num_non_blocking_error: '1',
      command_name: 'compact',
      'http.request.body.size': 12,
    }
    expect(stored(signals)).toEqual(signals)
  })
})
