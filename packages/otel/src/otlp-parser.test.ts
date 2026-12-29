import { describe, expect, it } from 'vitest'
import { logsRequest, nanos, str } from './otel.fixture'
import { parseOtlpLogsRequest, parseUnixNanoToMs } from './otlp-parser'
import { parseProtobufLogsRequest } from './otlp-protobuf'
import { concat, field, logsJson, otlpProtobufBytes } from './otlp-protobuf.fixture'
import type { OtlpKeyValueInput } from './sanitize'

const RECEIVED_AT = Date.UTC(2026, 11, 11, 12, 0, 0)
const base = { orgId: 'org-a', receivedAt: RECEIVED_AT }

/** Wire bytes of string and key-value list attributes, as the repeated field `tag`. */
function wireAttributes(tag: number, attributes: readonly OtlpKeyValueInput[]): Uint8Array {
  const utf8 = new TextEncoder()
  return concat(
    ...attributes.map(({ key, value }) => {
      const nested = value?.kvlistValue?.values
      const anyValue = nested
        ? field(6, wireAttributes(1, nested))
        : field(1, utf8.encode(value?.stringValue ?? ''))
      return field(tag, concat(field(1, utf8.encode(key)), field(2, anyValue)))
    }),
  )
}

describe('OTLP/HTTP JSON log parser', () => {
  it('converts unix nanoseconds to epoch ms and treats zero or malformed values as unknown', () => {
    expect(parseUnixNanoToMs('1765454400123456789')).toBe(1765454400123)
    expect(parseUnixNanoToMs(1_765_454_400_000_000)).toBe(1_765_454_400)
    expect(parseUnixNanoToMs('0')).toBeNull()
    expect(parseUnixNanoToMs('invalid')).toBeNull()
    expect(parseUnixNanoToMs('9'.repeat(40))).toBeNull()
    expect(parseUnixNanoToMs(null)).toBeNull()
  })

  it('normalizes agent skill, command, MCP and api_request records', () => {
    const payload = logsRequest(
      [
        {
          timeUnixNano: '1765454400000000000',
          severityText: 'INFO',
          body: { stringValue: 'claude_code.tool_result' },
          attributes: [
            str('event.name', 'tool_result'),
            str('session.id', 'sess-1'),
            str('prompt.id', 'prompt-1'),
            str('tool_name', 'Skill'),
            str(
              'tool_parameters',
              JSON.stringify({
                skill_name: 'upload-creas',
                mcp_server_name: 'forge',
                mcp_tool_name: 'publish',
                bash_command: 'deploy --token=abc',
              }),
            ),
            str('success', 'true'),
            { key: 'duration_ms', value: { intValue: '420' } },
            str('prompt', 'sensitive prompt'),
          ],
        },
        {
          eventName: 'claude_code.api_request',
          timeUnixNano: '0',
          observedTimeUnixNano: '1765454405000000000',
          attributes: [
            str('model', 'claude-sonnet-4-6'),
            { key: 'cost_usd', value: { doubleValue: 0.042 } },
            { key: 'input_tokens', value: { intValue: 1500 } },
            { key: 'output_tokens', value: { intValue: '350' } },
            { key: 'cache_read_tokens', value: { intValue: 8000 } },
            { key: 'cache_creation_tokens', value: { doubleValue: 2.5 } },
            { key: 'success', value: { boolValue: false } },
            str('error_type', 'rate_limit'),
            str('error', '429 for Bearer abcdefgh12345678'),
          ],
        },
      ],
      [str('service.name', 'claude-code'), str('user.email', 'alice@example.test')],
    )

    const res = parseOtlpLogsRequest(payload, { ...base, captureContent: false })
    expect(res.rejectedCount).toBe(0)
    const [first, second] = res.events

    expect(first).toMatchObject({
      eventName: 'tool_result',
      serviceName: 'claude-code',
      userEmail: 'alice@example.test',
      skillName: 'upload-creas',
      mcpServer: 'forge',
      mcpTool: 'publish',
      success: 1,
      durationMs: 420,
      bodyText: null,
    })
    const firstAttrs = JSON.parse(first?.attributesJson ?? '{}') as Record<string, unknown>
    expect(firstAttrs).not.toHaveProperty('prompt')
    expect(firstAttrs).not.toHaveProperty('tool_parameters')
    expect(firstAttrs['service.name']).toBe('claude-code')

    expect(second).toMatchObject({
      eventName: 'claude_code.api_request',
      observedAt: 1765454405000,
      model: 'claude-sonnet-4-6',
      inputTokens: 1500,
      outputTokens: 350,
      cacheReadTokens: 8000,
      cacheCreationTokens: null,
      success: 0,
      errorType: 'rate_limit',
      errorMessage: '429 for [redacted]',
    })
    expect(second?.costUsd).toBeCloseTo(0.042)
  })

  it('drops tool payloads and workstation details unless content capture is on, over both encodings', () => {
    const attributes: OtlpKeyValueInput[] = [
      str('event.name', 'codex.tool_result'),
      str('tool_name', 'lookup'),
      str('session.id', 'session-a'),
      str('prompt.id', 'turn-a'),
      str('arguments', '{"query":"private question"}'),
      str(' Output ', 'private answer'),
      str('context', '[{"output":"private nested result","success":true}]'),
      {
        key: 'details',
        value: {
          kvlistValue: {
            values: [
              str('Process.Owner', 'private-login'),
              str('x-api-key', 'PLACEHOLDER'),
              str('output_format', 'text'),
            ],
          },
        },
      },
      str('output_tokens', '31'),
      str('x-api-key', 'PLACEHOLDER'),
    ]
    const resource = [
      str('user.email', 'agent@example.test'),
      str('process.owner', 'private-login'),
      str('workspace.host_paths', '["/private/path"]'),
    ]
    const json = logsRequest([{ attributes }], resource)
    const wire = field(
      1,
      concat(
        field(1, wireAttributes(1, resource)),
        field(2, field(2, wireAttributes(6, attributes))),
      ),
    )
    const kept = {
      'user.email': 'agent@example.test',
      'event.name': 'codex.tool_result',
      'session.id': 'session-a',
      'prompt.id': 'turn-a',
      tool_name: 'lookup',
      output_tokens: '31',
    }
    const expected = [
      {
        captureContent: false,
        stored: { ...kept, context: [{ success: true }], details: { output_format: 'text' } },
      },
      {
        captureContent: true,
        stored: {
          ...kept,
          'process.owner': 'private-login',
          'workspace.host_paths': ['/private/path'],
          arguments: { query: 'private question' },
          Output: 'private answer',
          context: [{ output: 'private nested result', success: true }],
          details: { 'Process.Owner': 'private-login', output_format: 'text' },
        },
      },
    ]
    for (const { captureContent, stored } of expected) {
      const options = { ...base, captureContent }
      for (const { events } of [
        parseOtlpLogsRequest(json, options),
        parseProtobufLogsRequest(wire, options),
      ]) {
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          orgId: 'org-a',
          eventName: 'codex.tool_result',
          userEmail: 'agent@example.test',
          toolName: 'lookup',
          promptId: 'turn-a',
          sessionId: 'session-a',
          outputTokens: 31,
        })
        expect(JSON.parse(events[0]!.attributesJson)).toEqual(stored)
      }
    }
  })

  it('normalizes only completed Codex token aliases, without persisting them', () => {
    const aliases = [
      str('input_token_count', '123'),
      str('output_token_count', '45'),
      { key: 'cached_token_count', value: { intValue: '67' } },
    ]
    const completed = [
      str('event.name', 'codex.sse_event'),
      str('event.kind', 'response.completed'),
    ]
    const payload = logsRequest([
      { attributes: [...completed, ...aliases] },
      {
        attributes: [
          ...completed,
          ...aliases,
          { key: 'input_tokens', value: { intValue: '0' } },
          { key: 'output_tokens', value: { intValue: '8' } },
          { key: 'cache_read_tokens', value: { intValue: '9' } },
        ],
      },
      {
        attributes: [
          ...completed,
          str('input_tokens', 'invalid'),
          str('input_token_count', '22'),
          str('output_token_count', '-1'),
          str('cached_token_count', '2.5'),
        ],
      },
      {
        attributes: [
          ...completed,
          str('input_token_count', '1000000000001'),
          str('output_token_count', 'not-a-number'),
          str('cached_token_count', 'token=synthetic-secret'),
        ],
      },
      {
        attributes: [
          ...completed,
          str('input_token_count', '1000000000000.00001'),
          str('output_token_count', '1e3'),
          str('cached_token_count', '0x10'),
        ],
      },
      {
        attributes: [
          ...completed,
          { key: 'input_token_count', value: { intValue: `${' '.repeat(70)}1.5` } },
          str('output_token_count', '12\0'),
          str('cached_token_count', `${' '.repeat(2050)}25`),
        ],
      },
      {
        attributes: [
          str('event.name', 'codex.sse_event'),
          str('event.kind', 'response.created'),
          ...aliases,
        ],
      },
      {
        attributes: [
          str('event.name', 'codex.api_request'),
          str('event.kind', 'response.completed'),
          ...aliases,
        ],
      },
      { attributes: completed },
    ])

    for (const captureContent of [false, true]) {
      const { events } = parseOtlpLogsRequest(payload, { ...base, captureContent })
      expect(
        events.map(({ inputTokens, outputTokens, cacheReadTokens }) => [
          inputTokens,
          outputTokens,
          cacheReadTokens,
        ]),
      ).toEqual([
        [123, 45, 67],
        [0, 8, 9],
        [22, null, null],
        [null, null, null],
        [null, null, null],
        [null, null, 25],
        [null, null, null],
        [null, null, null],
        [null, null, null],
      ])
      for (const event of events) {
        expect(event.attributesJson).not.toMatch(
          /input_token_count|output_token_count|cached_token_count|synthetic-secret/,
        )
      }
    }
  })

  it('ignores tracing source locations without overriding explicit event names', () => {
    const tracingDefault = 'event otel/src/events/session_telemetry.rs:368'
    const payload = logsRequest([
      { eventName: tracingDefault, attributes: [str('event.name', 'codex.api_request')] },
      {
        eventName: `event ${'nested/'.repeat(40)}telemetry.rs:42`,
        attributes: [str('event.name', 'deep.path')],
      },
      { eventName: 'agent.api_request', attributes: [str('event.name', 'ignored')] },
      { attributes: [str('event.name', 'claude_code.tool_result')] },
      { eventName: tracingDefault, attributes: [str('name', 'fallback')] },
      { eventName: tracingDefault, body: { stringValue: 'private.body' } },
    ])

    const { events } = parseOtlpLogsRequest(payload, { ...base, captureContent: false })
    expect(events.map((event) => event.eventName)).toEqual([
      'codex.api_request',
      'deep.path',
      'agent.api_request',
      'claude_code.tool_result',
      'fallback',
      'log',
    ])
  })

  it('normalizes binary logs with the same string and attribute caps as JSON', () => {
    const options = { ...base, captureContent: false, maxStringChars: 8, maxAttributesBytes: 120 }
    const binary = parseProtobufLogsRequest(otlpProtobufBytes('logs'), options)
    const json = parseOtlpLogsRequest(logsJson, options)
    expect(binary.rejectedCount).toBe(0)
    expect(binary.events).toEqual(
      json.events.map((event) => ({ ...event, id: expect.any(String) })),
    )
    expect(binary.events[0]).toMatchObject({
      eventName: 'codex.to',
      observedAt: 1765454400123,
      bodyText: null,
    })
    expect(
      new TextEncoder().encode(binary.events[0]?.attributesJson).byteLength,
    ).toBeLessThanOrEqual(120)
  })

  it('names events from the body only when content capture is on', () => {
    const payload = logsRequest([
      { body: { stringValue: 'client-acme-merger' } },
      { body: { stringValue: 'a free text body' }, timeUnixNano: nanos(RECEIVED_AT - 5000) },
    ])

    const masked = parseOtlpLogsRequest(payload, { ...base, captureContent: false })
    expect(masked.events.map((e) => [e.eventName, e.bodyText])).toEqual([
      ['log', null],
      ['log', null],
    ])
    expect(masked.events[0]?.observedAt).toBe(RECEIVED_AT)
    expect(masked.events[1]?.observedAt).toBe(RECEIVED_AT - 5000)

    const captured = parseOtlpLogsRequest(payload, { ...base, captureContent: true })
    expect(captured.events.map((e) => [e.eventName, e.bodyText])).toEqual([
      ['client-acme-merger', null],
      ['log', 'a free text body'],
    ])
  })

  it('stores captured tool parameters as filtered objects and rejects out-of-range counters', () => {
    const payload = logsRequest([
      {
        attributes: [
          str('event.name', 'tool_result'),
          str('tool_parameters', JSON.stringify({ skill_name: 's1', api_key: 'k', path: '/x' })),
          { key: 'input_tokens', value: { intValue: '1000000000001' } },
          { key: 'output_tokens', value: { intValue: '9007199254740993' } },
          { key: 'cost_usd', value: { doubleValue: -1 } },
        ],
      },
    ])
    const [event] = parseOtlpLogsRequest(payload, { ...base, captureContent: true }).events

    expect(event?.skillName).toBe('s1')
    expect(JSON.parse(event?.attributesJson ?? '{}').tool_parameters).toEqual({
      skill_name: 's1',
      path: '/x',
    })
    expect(event?.inputTokens).toBeNull()
    expect(event?.outputTokens).toBeNull()
    expect(event?.costUsd).toBeNull()
  })

  it('redacts credentials in normalized columns, also when a length cap cuts through them', () => {
    const ingestKey = `otlp_${'0'.repeat(48)}`
    const prefix = 'x'.repeat(220)
    const [event] = parseOtlpLogsRequest(
      logsRequest([
        {
          // 220 + 1 + 53 chars: the 256-char cap alone would keep a 35-char key fragment.
          eventName: `${prefix} ${ingestKey}`,
          severityText: 'token=abc',
          attributes: [
            str('tool_name', `sk_${'b'.repeat(20)}`),
            str('model', 'opus'),
            // A NUL splitting the key must not hide it from the matcher once removed.
            str('session.id', `otlp_${'0'.repeat(24)}\0${'0'.repeat(24)}`),
            str('user.id', `abc\0otlp_${'0'.repeat(48)}`),
            str('command_name', 'risk-assessment-checklist-v2'),
            str('note', `${'y'.repeat(2030)} ${ingestKey}`),
          ],
        },
      ]),
      { ...base, captureContent: false },
    ).events
    expect(event).toMatchObject({
      eventName: `${prefix} [redacted]`,
      severityText: '[redacted]',
      toolName: '[redacted]',
      model: 'opus',
      sessionId: '[redacted]',
      userId: 'abc[redacted]',
      commandName: 'risk-assessment-checklist-v2',
    })
    expect(event?.attributesJson).not.toContain('otlp_')
  })

  it('accepts an empty ProtoJSON request and enforces the record cap', () => {
    expect(parseOtlpLogsRequest({}, { ...base, captureContent: false })).toEqual({
      events: [],
      rejectedCount: 0,
    })
    const capped = parseOtlpLogsRequest(logsRequest([{}, {}, {}]), {
      ...base,
      captureContent: false,
      maxBatchRecords: 2,
    })
    expect(capped.events).toHaveLength(2)
    expect(capped.rejectedCount).toBe(1)
    expect(() =>
      parseOtlpLogsRequest({ resourceLogs: 'nope' }, { ...base, captureContent: false }),
    ).toThrow()
  })

  it('bounds resource attributes repeated in every row', () => {
    const resource = Array.from({ length: 40 }, (_, i) => str(`res.${i}`, 'v'.repeat(100)))
    const { events, rejectedCount } = parseOtlpLogsRequest(logsRequest([{}, {}], resource), {
      ...base,
      captureContent: false,
    })
    expect(rejectedCount).toBe(0)
    expect(events).toHaveLength(2)
    for (const event of events) {
      expect(event.attributesJson.length).toBeLessThanOrEqual(2048 + 32)
    }
  })
})
