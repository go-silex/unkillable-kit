import { describe, expect, it } from 'vitest'
import { str } from './otel.fixture'
import { parseProtobufTracesRequest } from './otlp-protobuf'
import { parseOtlpTracesRequest } from './otlp-traces'
import {
  CHILD_SPAN_ID,
  ROOT_SPAN_ID,
  TRACE_ID,
  tracesJson,
  tracesProtobufBytes,
} from './otlp-traces.fixture'

const RECEIVED = Date.UTC(2026, 11, 11, 14, 0, 0)
const OPTIONS = { orgId: 'org-a', receivedAt: RECEIVED }
const SPAN = {
  traceId: TRACE_ID,
  spanId: ROOT_SPAN_ID,
  startTimeUnixNano: '1765454400000000000',
  endTimeUnixNano: '1765454400000001000',
}

function parse(spans: unknown[], options: { maxBatchRecords?: number } = {}) {
  return parseOtlpTracesRequest(
    { resourceSpans: [{ scopeSpans: [{ spans }] }] },
    {
      ...OPTIONS,
      ...options,
    },
  )
}

type Patch = (value: unknown) => Record<string, unknown>

function parsePatched(patch: Patch, value: unknown) {
  return parseOtlpTracesRequest(
    { resourceSpans: [{ scopeSpans: [{ spans: [{ ...SPAN, ...patch(value) }] }] }] },
    OPTIONS,
  )
}

const expectedRows = [
  {
    orgId: 'org-a',
    traceId: TRACE_ID,
    spanId: ROOT_SPAN_ID,
    parentSpanId: null,
    startTimeUs: 1_765_454_400_123_456,
    endTimeUs: 1_765_454_400_223_456,
    receivedAt: RECEIVED,
    kind: 'server',
    statusCode: 'error',
    serviceName: 'checkout',
    serviceVersion: '1.2.3',
    deploymentEnvironment: 'staging',
    operationCategory: 'http',
    httpMethod: 'GET',
    httpStatusCode: 503,
  },
  {
    orgId: 'org-a',
    traceId: TRACE_ID,
    spanId: CHILD_SPAN_ID,
    parentSpanId: ROOT_SPAN_ID,
    startTimeUs: 1_765_454_400_130_000,
    endTimeUs: 1_765_454_400_130_000,
    receivedAt: RECEIVED,
    kind: 'client',
    statusCode: 'unset',
    serviceName: 'checkout',
    serviceVersion: '1.2.3',
    deploymentEnvironment: 'staging',
    operationCategory: 'db',
    httpMethod: null,
    httpStatusCode: null,
  },
]

describe('OTLP trace normalization', () => {
  it('projects JSON and upstream protobuf spans to the same structural rows', () => {
    for (const parsed of [
      parseOtlpTracesRequest(tracesJson, OPTIONS),
      parseProtobufTracesRequest(tracesProtobufBytes(), OPTIONS),
    ]) {
      expect(parsed.rejectedCount).toBe(2)
      expect(parsed.spans.map(({ id, ...row }) => row)).toEqual(expectedRows)
      for (const row of parsed.spans) expect(row.id).toMatch(/^sp_[0-9a-f-]{36}$/)
      // Span names, status messages, URLs, query text, attributes and events never reach a row.
      const stored = JSON.stringify(parsed.spans)
      for (const text of ['users/42', 'PLACEHOLDER', 'private', 'secret_table', 'example.test']) {
        expect(stored).not.toContain(text)
      }
    }
  })

  it('accepts empty exports and JSON enum names, normalizing uppercase hex ids', () => {
    expect(parseOtlpTracesRequest({}, OPTIONS)).toEqual({ spans: [], rejectedCount: 0 })
    expect(parseProtobufTracesRequest(null, OPTIONS)).toEqual({ spans: [], rejectedCount: 0 })
    const { spans } = parse([
      {
        ...SPAN,
        traceId: TRACE_ID.toUpperCase(),
        parentSpanId: '',
        kind: 'SPAN_KIND_PRODUCER',
        status: { code: 'STATUS_CODE_OK' },
        attributes: [str('messaging.system', 'kafka'), str('http.method', 'BREW')],
      },
    ])
    expect(spans[0]).toMatchObject({
      traceId: TRACE_ID,
      parentSpanId: null,
      kind: 'producer',
      statusCode: 'ok',
      operationCategory: 'http',
      httpMethod: '_OTHER',
    })
  })

  it('rejects spans that would describe a misleading trace', () => {
    const invalid = [
      { ...SPAN, traceId: undefined },
      { ...SPAN, traceId: '0'.repeat(32) },
      { ...SPAN, traceId: TRACE_ID.slice(2) },
      { ...SPAN, traceId: `${TRACE_ID.slice(1)}g` },
      { ...SPAN, spanId: '0'.repeat(16) },
      { ...SPAN, spanId: `${ROOT_SPAN_ID}00` },
      { ...SPAN, parentSpanId: '0'.repeat(16) },
      { ...SPAN, parentSpanId: 'xyz' },
      { ...SPAN, parentSpanId: ROOT_SPAN_ID },
      { ...SPAN, startTimeUnixNano: undefined },
      { ...SPAN, startTimeUnixNano: '0' },
      { ...SPAN, endTimeUnixNano: '-5' },
      { ...SPAN, endTimeUnixNano: '1765454399999999999' },
      { ...SPAN, startTimeUnixNano: '1765454400000000900', endTimeUnixNano: '1765454400000000100' },
      { ...SPAN, endTimeUnixNano: '99999999999999999999' },
      { ...SPAN, kind: 6 },
      { ...SPAN, kind: 'SERVER' },
      { ...SPAN, status: { code: 3 } },
      { ...SPAN, status: { code: -1 } },
    ]
    expect(parse(invalid)).toEqual({ spans: [], rejectedCount: invalid.length })
  })

  it('keeps only bounded HTTP status codes and caps the batch', () => {
    const attrs = (code: unknown) => [
      { key: 'http.response.status_code', value: { intValue: code } },
    ]
    const { spans } = parse([
      { ...SPAN, attributes: attrs(99) },
      { ...SPAN, spanId: CHILD_SPAN_ID, attributes: attrs('600') },
    ])
    expect(spans.map((span) => span.httpStatusCode)).toEqual([null, null])
    // Legal ProtoJSON spellings decode like protobuf; other spellings are dropped, span kept.
    const statuses = [
      503,
      '503',
      '5e2',
      '5.03E2',
      '5.00e2',
      '50000e-2',
      ' 200',
      '200 ',
      '0x1f4',
      '500.5',
      '',
      '1e400',
      '500.00000000000001',
      503.5,
    ]
    const decoded = parse(
      statuses.map((code, index) => ({
        ...SPAN,
        spanId: (index + 1).toString(16).padStart(16, '0'),
        attributes: attrs(code),
      })),
    )
    expect(decoded.spans.map((span) => span.httpStatusCode)).toEqual([
      503,
      503,
      500,
      503,
      500,
      500,
      ...Array(8).fill(null),
    ])
    // A long malformed status is dropped in bounded time, keeping the span.
    const long = `${'1'.repeat(100_000)}x`
    const started = performance.now()
    expect(parse([{ ...SPAN, attributes: attrs(long) }]).spans[0]?.httpStatusCode).toBeNull()
    expect(performance.now() - started).toBeLessThan(200)
    expect(parse([SPAN, SPAN, { ...SPAN, kind: 9 }], { maxBatchRecords: 1 })).toMatchObject({
      spans: [{ spanId: ROOT_SPAN_ID }],
      rejectedCount: 2,
    })
  })

  it('decodes quoted HTTP statuses by exact value, whatever the padding', () => {
    const spelled = (code: number) => {
      const digits = String(code)
      const lead = digits[0] ?? ''
      return [
        `00${digits}`,
        `${digits}.000`,
        `${digits}e0000`,
        `${digits}e-0`,
        `${lead}.${digits.slice(1)}e+0002`,
        `${digits}00e-0002`,
        `0.${digits}e3`,
        `${digits}000000e-000006`,
      ]
    }
    const cases = [100, 404, 503, 599].flatMap((code) =>
      spelled(code).map((text) => [text, code] as const),
    )
    const { spans } = parse(
      cases.map(([text], index) => ({
        ...SPAN,
        spanId: (index + 1).toString(16).padStart(16, '0'),
        attributes: [{ key: 'http.response.status_code', value: { intValue: text } }],
      })),
    )
    expect(spans.map((span) => span.httpStatusCode)).toEqual(cases.map(([, code]) => code))
    // A quoted zero is a present value: like protobuf, it hides the legacy key and stores nothing.
    const zeroes = ['-0e17', '0e999999', '0.000', '-0']
    const legacy = parse(
      zeroes.map((zero, index) => ({
        ...SPAN,
        spanId: (index + 1).toString(16).padStart(16, '0'),
        attributes: [
          { key: 'http.response.status_code', value: { intValue: zero } },
          { key: 'http.status_code', value: { intValue: '503' } },
        ],
      })),
    )
    expect(legacy.spans.map((span) => span.httpStatusCode)).toEqual(zeroes.map(() => null))
  })

  it('rejects malformed JSON envelopes', () => {
    for (const payload of [
      { resourceSpans: 'nope' },
      { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: 7 }] }] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: [{ kind: true }] }] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: [{ ...SPAN, events: 'invalid' }] }] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: [{ ...SPAN, links: [{ traceId: 1 }] }] }] }] },
      { resourceSpans: [{ scopeSpans: [{ spans: [{ ...SPAN, status: { message: 5 } }] }] }] },
      { resourceSpans: [{ scopeSpans: [{ scope: { name: 5 }, spans: [SPAN] }] }] },
    ]) {
      expect(() => parseOtlpTracesRequest(payload, OPTIONS)).toThrow()
    }
  })

  it('accepts every ProtoJSON spelling of numeric fields it drops, rejecting other JSON kinds', () => {
    const legal = [1, '1', '1e2', 1.5, 4_294_967_296, 1_765_454_400_000_000_000, 'NaN', '-Infinity']
    const patches: Patch[] = [
      (value) => ({ flags: value }),
      (value) => ({ droppedAttributesCount: value }),
      (value) => ({ droppedEventsCount: value }),
      (value) => ({ droppedLinksCount: value }),
      (value) => ({ events: [{ timeUnixNano: value, droppedAttributesCount: value }] }),
      (value) => ({ links: [{ traceId: TRACE_ID, spanId: ROOT_SPAN_ID, flags: value }] }),
      (value) => ({ attributes: [{ key: 'm', value: { doubleValue: value } }] }),
      (value) => ({ attributes: [{ key: 'n', value: { intValue: value } }] }),
    ]
    for (const patch of patches) {
      for (const value of legal) expect(parsePatched(patch, value).spans).toHaveLength(1)
      for (const value of [true, {}, []]) expect(() => parsePatched(patch, value)).toThrow()
    }
    // Bare nanosecond span times beyond 2^53 still project when they stay ordered.
    expect(
      parsePatched(
        () => ({
          startTimeUnixNano: 1_765_454_400_000_000_000,
          endTimeUnixNano: 1_765_454_400_001_000_000,
        }),
        null,
      ).spans,
    ).toHaveLength(1)
  })

  it('keeps resource values only as technical tokens and accepts ProtoJSON doubles', () => {
    const resource = (service: string, version: string, environment: string) => ({
      attributes: [
        { key: 'service.name', value: { stringValue: service } },
        { key: 'service.version', value: { stringValue: version } },
        { key: 'deployment.environment.name', value: { stringValue: environment } },
        { key: 'sample.ratio', value: { doubleValue: 'NaN' } },
      ],
    })
    const span = {
      ...SPAN,
      attributes: [{ key: 'measure', value: { doubleValue: 'Infinity' } }],
      events: [{ timeUnixNano: '1765454400000000500', name: 'retry' }],
    }
    const project = (service: string, version: string, environment: string) =>
      parseOtlpTracesRequest(
        {
          resourceSpans: [
            { resource: resource(service, version, environment), scopeSpans: [{ spans: [span] }] },
          ],
        },
        OPTIONS,
      ).spans[0]
    expect(project('unknown_service:bash', '1.4.2+build.7', 'production')).toMatchObject({
      serviceName: 'unknown_service:bash',
      serviceVersion: '1.4.2+build.7',
      deploymentEnvironment: 'production',
    })
    expect(
      project('https://checkout.example.test/api?region=eu', 'release notes', 'prod/eu?x=1'),
    ).toMatchObject({ serviceName: null, serviceVersion: null, deploymentEnvironment: null })
    expect(
      project('mailto:ops@example.test', 'team@example.test', 'unknown_service:prod'),
    ).toMatchObject({ serviceName: null, serviceVersion: null, deploymentEnvironment: null })
    expect(project('unknown_service:', '1', 'staging')).toMatchObject({ serviceName: null })
    for (const name of ['unknown_service:_worker', 'unknown_service:.hidden']) {
      expect(project(name, '1', 'staging')).toMatchObject({ serviceName: name })
    }
    for (const name of [
      'unknown_service:bin/sh',
      'unknown_service:a b',
      '_worker',
      'unknown_service:x?y',
    ]) {
      expect(project(name, '1', 'staging')).toMatchObject({ serviceName: null })
    }
  })
})
