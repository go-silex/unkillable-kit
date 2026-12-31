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
  const stored = await d1.prepare('SELECT * FROM otel_events').bind().all()
  const events = (await listOtelEvents(d1, { orgId: ORG_A })).items
  const summary = await getOtelSummary(d1, { orgId: ORG_A, fromMs: T0 - 1, toMs: T0 + 1 })
  return { d1, post, raw: JSON.stringify(stored), events, summary }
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
        context: { errorMessage: '[redacted]', region: 'local', error: true },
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
      expect(sanitizeAttributes({ [key]: error }, { captureContent: false })).toEqual({
        [key]: masked,
      })
      expect(sanitizeAttributes({ [key]: error }, { captureContent: true })).toEqual({
        [key]: error,
      })
    }
    const nestedType = { error: { type: { note: TEXT } } }
    expect(JSON.stringify(sanitizeAttributes(nestedType, { captureContent: false }))).not.toContain(
      TEXT,
    )
  })

  it('drops nested JSON text that holds filtered values, and keeps other text as sent', () => {
    const off = (attempt: string, maxStringChars = 2048) =>
      sanitizeAttributes({ details: { attempt } }, { captureContent: false, maxStringChars })
    const dropped = { details: { attempt: null } }
    const nested = JSON.stringify({ data: JSON.stringify({ prompt: TEXT }) })
    for (const text of [
      `{"errorMessage":"${TEXT}","code":7}`,
      `[{"prompt":"${TEXT}"}]`,
      // The parsed value keeps only the last of repeated members; the stored text would not.
      `{"step":{"prompt":"${TEXT}"},"step":"ok"}`,
      `{"id":9007199254740993,"prompt":"${TEXT}"}`,
      `{"pr\\u006fmpt":"${TEXT}"}`,
      nested,
    ]) {
      expect(off(text)).toEqual(dropped)
      expect(sanitizeAttributes({ details: { attempt: text } }, { captureContent: true })).toEqual({
        details: { attempt: text },
      })
    }
    // Text cut by the length cap, at every position where some content is left.
    for (let cap = nested.indexOf(TEXT) + 1; cap <= nested.length; cap += 1) {
      expect(off(nested, cap)).toEqual(dropped)
    }
    for (const text of [
      '{ "id": 9007199254740993, "cost": 1e20 }',
      '{"ok":true,"error":null,"input_tokens":3}',
      '[INFO] started',
      '["prompt", "error"]',
    ]) {
      expect(off(text)).toEqual({ details: { attempt: text } })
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
      expect(sanitizeAttributes({ [key]: TEXT }, { captureContent: false })).toEqual({})
      expect(sanitizeAttributes({ [key]: TEXT }, { captureContent: true })).toEqual({ [key]: TEXT })
    }
  })

  it('never drops attributes of a row because short error text was masked', () => {
    const attributes = [str('errorMessage', 'x'), str('kit.runtime', 'server')]
    const resource = [
      str('deployment.environment.name', 'production'),
      str('error', 'x'),
      ...Array.from({ length: 49 }, (_, i) =>
        str(`k${String(i).padStart(2, '0')}`, 'v'.repeat(31)),
      ),
    ]
    const keys = (captureContent: boolean, maxAttributesBytes: number) => {
      const options = { orgId: ORG_A, receivedAt: T0, captureContent, maxAttributesBytes }
      const { events } = parseOtlpLogsRequest(logsRequest([{ attributes }], resource), options)
      return Object.keys(JSON.parse(events[0]?.attributesJson ?? '{}'))
    }
    for (let cap = 60; cap <= 2300; cap += 1) {
      const masked = keys(false, cap)
      expect(keys(true, cap).filter((key) => !masked.includes(key))).toEqual([])
    }
  })

  it('keeps the environment of metric points and losses when filtering shrinks a value', async () => {
    const labels = (count: number, size: number, last: number) => [
      ...Array.from({ length: count }, (_, i) =>
        str(`k${String(i).padStart(2, '0')}`, 'v'.repeat(size)),
      ),
      str('kzz', 'v'.repeat(last)),
    ]
    const environment = str('deployment.environment.name', 'production')
    // Each group fills the resource budget exactly, before the filtered value.
    const cases = [
      [...labels(49, 31, 13), str('details', JSON.stringify({ data: `{"prompt":"${TEXT}"}` }))],
      [...labels(48, 32, 5), str('worker.backend.io.exception.message', '\u20ac')],
      [...labels(48, 32, 5), str('worker.backend.io.exception.message', TEXT)],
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
    const off = (raw: Record<string, unknown>) => sanitizeAttributes(raw, { captureContent: false })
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
      expect(off({ [key]: TEXT })).toEqual({ [key.trim()]: '[redacted]' })
      expect(off({ [key]: '' })).toEqual({ [key.trim()]: '' })
    }
    for (const key of ['command', 'process.command_line', 'bash_command', 'http.request.body']) {
      expect(off({ [key]: TEXT })).toEqual({})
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
      command_source: 'builtin',
      'http.request.body.size': 12,
      'tech.stack': 'workers',
    }
    expect(off(signals)).toEqual(signals)
  })
})
