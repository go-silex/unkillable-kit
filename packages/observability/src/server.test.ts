import { describe, expect, it, vi } from 'vitest'
import { createExceptionReporter, type ExceptionReporterOptions } from './server'

const FIXTURE = 'diagnostic-fixture-41e9aa'
const KEY = 'otlp_fixture_ingest_key_00000000'
const ENDPOINT = 'https://telemetry.example.test/v1/logs'

interface Sent {
  url: string
  init: RequestInit
  body: {
    resourceLogs: Array<{
      resource: { attributes: Array<{ key: string; value: Record<string, unknown> }> }
      scopeLogs: Array<{
        logRecords: Array<{
          eventName: string
          severityText: string
          timeUnixNano: string
          attributes: Array<{ key: string; value: Record<string, unknown> }>
        }>
      }>
    }>
  }
}

function harness(overrides: Partial<ExceptionReporterOptions> = {}, respond = () => 200) {
  const sent: Sent[] = []
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init!, body: JSON.parse(String(init!.body)) })
    return new Response('{}', { status: respond() })
  })
  const onDrop = vi.fn()
  const reporter = createExceptionReporter({
    endpoint: ENDPOINT,
    ingestKey: KEY,
    environment: 'test',
    service: { serviceName: 'example-api', serviceVersion: 'v1' },
    browser: { serviceName: 'example-web', serviceVersion: 'v1' },
    browserLocations: ['web.route-error'],
    serverLocations: ['api.auth'],
    fetch: fetch as typeof globalThis.fetch,
    now: () => 1_700_000_000_000,
    onDrop,
    ...overrides,
  })
  return { reporter, sent, fetch, onDrop }
}

function attrs(list: Array<{ key: string; value: Record<string, unknown> }>) {
  return Object.fromEntries(list.map(({ key, value }) => [key, Object.values(value)[0]]))
}

function record(sent: Sent, index = 0) {
  const resourceLogs = sent.body.resourceLogs[0]!
  const log = resourceLogs.scopeLogs[0]!.logRecords[index]!
  return {
    resource: attrs(resourceLogs.resource.attributes),
    log,
    attributes: attrs(log.attributes),
  }
}

function relayRequest(body: string, headers: Record<string, string> = {}) {
  return new Request('https://api.example.test/api/observability/exceptions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  })
}

describe('createExceptionReporter capture', () => {
  it('exports one kit.exception record with server attribution and no error content', async () => {
    const { reporter, sent } = harness()
    const error = new TypeError(FIXTURE)
    error.stack = FIXTURE
    await reporter.capture(error)
    expect(sent).toHaveLength(1)
    const [first] = sent
    expect(first!.url).toBe(ENDPOINT)
    expect(first!.init.method).toBe('POST')
    expect(first!.init.redirect).toBe('manual')
    expect(new Headers(first!.init.headers).get('authorization')).toBe(`Bearer ${KEY}`)
    const { resource, log, attributes } = record(first!)
    expect(resource).toEqual({ 'service.name': 'example-api', 'service.version': 'v1' })
    expect(log.eventName).toBe('kit.exception')
    expect(log.severityText).toBe('ERROR')
    expect(log.timeUnixNano).toBe('1700000000000000000')
    expect(attributes).toEqual({
      'deployment.environment.name': 'test',
      'error.type': 'TypeError',
      'kit.runtime': 'server',
      'kit.fingerprint': expect.stringMatching(/^[0-9a-f]{32}$/),
      success: false,
    })
    expect(JSON.stringify(first!.body)).not.toContain(FIXTURE)
  })

  it('links the record to a well formed trace without exporting anything else', async () => {
    const { reporter, sent } = harness()
    const trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' }
    await reporter.capture(new TypeError(FIXTURE), { trace })
    const { log, attributes } = record(sent[0]!)
    expect(log).toMatchObject(trace)
    expect(attributes).not.toHaveProperty('traceId')
    expect(JSON.stringify(sent[0]!.body)).not.toContain(FIXTURE)
  })

  it.each([
    [
      'uppercase trace id',
      { traceId: '4BF92F3577B34DA6A3CE929D0E0E4736', spanId: '00f067aa0ba902b7' },
    ],
    ['zero span id', { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '0'.repeat(16) }],
    ['zero trace id', { traceId: '0'.repeat(32), spanId: '00f067aa0ba902b7' }],
    ['short trace id', { traceId: '4bf92f35', spanId: '00f067aa0ba902b7' }],
    [
      'non hex span id',
      { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: 'zzzzzzzzzzzzzzzz' },
    ],
    ['null', null],
  ])('ignores a malformed trace link: %s', async (_name, trace) => {
    const { reporter, sent } = harness()
    await reporter.capture(new TypeError('x'), { trace })
    const { log } = record(sent[0]!)
    expect(log).not.toHaveProperty('traceId')
    expect(log).not.toHaveProperty('spanId')
  })

  it('keeps the record shape unchanged without a trace option', async () => {
    const { reporter, sent } = harness()
    await reporter.capture(new TypeError('x'), { location: 'api.auth' })
    expect(Object.keys(record(sent[0]!).log).sort()).toEqual(
      [
        'attributes',
        'eventName',
        'observedTimeUnixNano',
        'severityNumber',
        'severityText',
        'timeUnixNano',
      ].sort(),
    )
  })

  it('keeps the fingerprint across requests, versions and environments', async () => {
    const a = harness()
    const b = harness({
      environment: 'production',
      service: { serviceName: 'example-api', serviceVersion: 'v2' },
    })
    await a.reporter.capture(new TypeError('first'))
    await a.reporter.capture(new TypeError('second'))
    await b.reporter.capture(new TypeError('third'))
    const prints = [...a.sent, ...b.sent].map((s) => record(s).attributes['kit.fingerprint'])
    expect(new Set(prints).size).toBe(1)
    await a.reporter.capture(new RangeError('other'))
    expect(record(a.sent[2]!).attributes['kit.fingerprint']).not.toBe(prints[0])
  })

  it('keeps approved server locations only', async () => {
    const { reporter, sent } = harness()
    await reporter.capture(new Error('x'), { location: 'api.auth' })
    await reporter.capture(new Error('x'), { location: 'web.route-error' })
    expect(record(sent[0]!).attributes['kit.location']).toBe('api.auth')
    expect(record(sent[1]!).attributes).not.toHaveProperty('kit.location')
  })

  it('reports a library-handled failure as Opaque', async () => {
    const { reporter, sent } = harness()
    await reporter.captureOpaque({ location: 'api.auth' })
    await reporter.captureOpaque()
    const first = record(sent[0]!)
    expect(first.attributes['error.type']).toBe('Opaque')
    expect(first.attributes['kit.runtime']).toBe('server')
    expect(first.attributes['kit.location']).toBe('api.auth')
    expect(record(sent[1]!).attributes).not.toHaveProperty('kit.location')
  })

  it('counts a delivery only on a confirmed acknowledgment', async () => {
    const answer = (body: BodyInit | null) =>
      harness({
        fetch: (async () => new Response(body, { status: 200 })) as typeof globalThis.fetch,
      })
    const outcome = async (body: BodyInit | null) => {
      const { reporter, onDrop } = answer(body)
      await reporter.capture(new Error('x'))
      return onDrop.mock.calls.map(([reason]) => reason)
    }
    expect(await outcome(JSON.stringify({ partialSuccess: { rejectedLogRecords: 1 } }))).toEqual([
      'export_rejected',
    ])
    expect(await outcome(JSON.stringify({ partialSuccess: { rejectedLogRecords: '2' } }))).toEqual([
      'export_rejected',
    ])
    for (const confirmed of [
      '{}',
      ' ',
      null,
      JSON.stringify({ partialSuccess: {} }),
      JSON.stringify({ partialSuccess: null }),
      JSON.stringify({ partialSuccess: { rejectedLogRecords: 0, errorMessage: 'ok' } }),
    ]) {
      expect(await outcome(confirmed)).toEqual([])
    }
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'))
        controller.error(new TypeError('connection reset'))
      },
    })
    for (const unconfirmed of [
      'not json',
      '"text"',
      JSON.stringify({ partialSuccess: 'x' }),
      JSON.stringify({ partialSuccess: { rejectedLogRecords: 'many' } }),
      '[]',
      JSON.stringify({ partialSuccess: [] }),
      JSON.stringify({ partialSuccess: { rejectedLogRecords: false } }),
      JSON.stringify({ partialSuccess: { rejectedLogRecords: -1 } }),
      JSON.stringify({ partialSuccess: { errorMessage: 7 } }),
      `{"pad":"${'x'.repeat(20_000)}"}`,
      broken,
    ]) {
      expect(await outcome(unconfirmed)).toEqual(['export_failed'])
    }
  })

  it('drops server records beyond the per-minute budget, then recovers', async () => {
    let now = 0
    const { reporter, sent, onDrop } = harness({ serverReportsPerMinute: 2, now: () => now })
    for (let i = 0; i < 3; i += 1) await reporter.capture(new Error('x'))
    expect(sent).toHaveLength(2)
    expect(onDrop).toHaveBeenCalledWith('rate_limited')
    now = 60_000
    await reporter.capture(new Error('x'))
    expect(sent).toHaveLength(3)
  })

  it('drops records while the export slots are busy and releases them afterwards', async () => {
    let release!: () => void
    const pending = new Promise<Response>((resolve) => {
      release = () => resolve(new Response(null, { status: 200 }))
    })
    const fetch = vi.fn(() => pending)
    const { reporter, onDrop } = harness({
      maxInFlight: 1,
      fetch: fetch as typeof globalThis.fetch,
    })
    const first = reporter.capture(new Error('x'))
    await reporter.capture(new Error('x'))
    expect(onDrop).toHaveBeenCalledWith('overloaded')
    const relayed = await reporter.relayBrowserReports(
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }] })),
    )
    expect(relayed.outcome).toBe('overloaded')
    // A malformed batch is refused as such, before the busy slot is considered.
    const malformed = await reporter.relayBrowserReports(relayRequest('{"reports": ['))
    expect(malformed.outcome).toBe('invalid')
    expect(onDrop).toHaveBeenCalledTimes(2)
    release()
    await first
    await reporter.capture(new Error('x'))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('does not spend the minute quota when the export slot refuses a capture', async () => {
    let open!: () => void
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const fetch = vi.fn(async () => {
      await gate
      return new Response(null, { status: 200 })
    })
    const { reporter, onDrop } = harness({
      maxInFlight: 1,
      serverReportsPerMinute: 2,
      browserReportsPerMinute: 1,
      fetch: fetch as typeof globalThis.fetch,
    })
    const held = reporter.capture(new Error('a'))
    await reporter.capture(new Error('b'))
    expect(onDrop.mock.calls).toEqual([['overloaded']])
    expect(
      (
        await reporter.relayBrowserReports(
          relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }] })),
        )
      ).outcome,
    ).toBe('overloaded')
    open()
    await held
    await reporter.capture(new Error('c'))
    expect(fetch).toHaveBeenCalledTimes(2)
    await reporter.capture(new Error('d'))
    expect(onDrop.mock.calls).toEqual([['overloaded'], ['overloaded'], ['rate_limited']])
    expect(fetch).toHaveBeenCalledTimes(2)
    const relayed = await reporter.relayBrowserReports(
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }] })),
    )
    expect(relayed.outcome).toBe('accepted')
    if (relayed.outcome === 'accepted') await relayed.delivery
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(
      (
        await reporter.relayBrowserReports(
          relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }] })),
        )
      ).outcome,
    ).toBe('rate_limited')
  })

  it('treats failed, rejected and timed-out exports as drops and never rejects', async () => {
    const failed = harness({}, () => 500)
    await expect(failed.reporter.capture(new Error('x'))).resolves.toBeUndefined()
    expect(failed.onDrop).toHaveBeenCalledWith('export_failed')

    const rejected = harness({
      fetch: (async () => {
        throw new TypeError('network down')
      }) as typeof globalThis.fetch,
      onDrop: () => {
        throw new Error('hook failure')
      },
    })
    await expect(rejected.reporter.capture(new Error('x'))).resolves.toBeUndefined()

    const hanging = harness({
      timeoutMs: 5,
      fetch: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        })) as typeof globalThis.fetch,
    })
    await hanging.reporter.capture(new Error('x'))
    expect(hanging.onDrop).toHaveBeenCalledWith('export_failed')
  })
})

describe('createExceptionReporter configuration', () => {
  const valid: ExceptionReporterOptions = {
    endpoint: ENDPOINT,
    ingestKey: KEY,
    environment: 'test',
    service: { serviceName: 'example-api', serviceVersion: 'v1' },
  }

  it('accepts HTTPS and loopback HTTP endpoints', () => {
    for (const endpoint of [
      ENDPOINT,
      'http://localhost:8787/v1/logs',
      'http://127.0.0.1/v1/logs',
    ]) {
      expect(() => createExceptionReporter({ ...valid, endpoint })).not.toThrow()
    }
  })

  it.each([
    ['plain HTTP endpoint', { endpoint: 'http://telemetry.example.test/v1/logs' }],
    [
      'endpoint credentials',
      { endpoint: Object.assign(new URL(ENDPOINT), { username: 'fixture' }).href },
    ],
    ['endpoint fragment', { endpoint: `${ENDPOINT}#x` }],
    ['endpoint without the logs path', { endpoint: 'https://telemetry.example.test/' }],
    ['unparsable endpoint', { endpoint: 'not a url' }],
    ['short key', { ingestKey: 'short' }],
    ['key with spaces', { ingestKey: 'otlp_fixture key with spaces' }],
    ['environment', { environment: '' }],
    ['service name', { service: { serviceName: 'example api', serviceVersion: 'v1' } }],
    ['browser version', { browser: { serviceName: 'example-web', serviceVersion: '' } }],
    ['browser location', { browserLocations: ['/api/tasks'] }],
    ['server location', { serverLocations: ['api auth'] }],
  ])('rejects an invalid %s without echoing the key', (_name, override) => {
    let message = ''
    try {
      createExceptionReporter({ ...valid, ...override })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toMatch(/^Invalid /)
    expect(message).not.toContain(KEY)
  })
})

describe('createExceptionReporter browser relay', () => {
  it('relays a strict projection with browser attribution and server time', async () => {
    const { reporter, sent } = harness()
    const result = await reporter.relayBrowserReports(
      relayRequest(
        JSON.stringify({
          reports: [
            { errorType: 'TypeError' },
            { errorType: 'Error', location: 'web.route-error' },
            { errorType: 'Opaque', location: 'web.unapproved' },
          ],
        }),
      ),
    )
    expect(result.outcome).toBe('accepted')
    if (result.outcome === 'accepted') await result.delivery
    expect(sent).toHaveLength(1)
    const first = record(sent[0]!)
    expect(first.resource).toEqual({ 'service.name': 'example-web', 'service.version': 'v1' })
    expect(first.log.timeUnixNano).toBe('1700000000000000000')
    expect(first.attributes['kit.runtime']).toBe('browser')
    expect(record(sent[0]!, 1).attributes['kit.location']).toBe('web.route-error')
    expect(record(sent[0]!, 2).attributes).not.toHaveProperty('kit.location')
  })

  it('is disabled without browser attribution', async () => {
    const { reporter, fetch } = harness({ browser: undefined })
    const result = await reporter.relayBrowserReports(
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }] })),
    )
    expect(result.outcome).toBe('disabled')
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['unsupported_media_type', relayRequest('{}', { 'content-type': 'text/plain' })],
    ['too_large', relayRequest('{}', { 'content-length': '4096' })],
    [
      'too_large',
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }], pad: 'x'.repeat(4096) })),
    ],
    ['invalid', relayRequest('')],
    ['invalid', relayRequest('{"reports": [')],
    ['invalid', relayRequest(JSON.stringify({ reports: [] }))],
    ['invalid', relayRequest(JSON.stringify({ reports: [{ errorType: 'CustomError' }] }))],
    [
      'invalid',
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error', message: FIXTURE }] })),
    ],
    [
      'invalid',
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error' }], userId: FIXTURE })),
    ],
    [
      'invalid',
      relayRequest(JSON.stringify({ reports: [{ errorType: 'Error', location: '/a/b' }] })),
    ],
    ['invalid', relayRequest(JSON.stringify({ reports: Array(11).fill({ errorType: 'Error' }) }))],
  ])('answers %s and exports nothing', async (outcome, request) => {
    const { reporter, fetch } = harness()
    expect((await reporter.relayBrowserReports(request)).outcome).toBe(outcome)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rejects invalid UTF-8 and an empty body stream', async () => {
    const { reporter } = harness()
    const bytes = new Request('https://api.example.test/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array([0x7b, 0xff, 0x7d]),
    })
    expect((await reporter.relayBrowserReports(bytes)).outcome).toBe('invalid')
    const empty = new Request('https://api.example.test/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
    expect((await reporter.relayBrowserReports(empty)).outcome).toBe('invalid')
  })

  it('limits browser volume separately from server captures', async () => {
    const { reporter, sent, onDrop } = harness({ browserReportsPerMinute: 3 })
    const body = JSON.stringify({ reports: [{ errorType: 'Error' }, { errorType: 'TypeError' }] })
    const first = await reporter.relayBrowserReports(relayRequest(body))
    if (first.outcome === 'accepted') await first.delivery
    expect((await reporter.relayBrowserReports(relayRequest(body))).outcome).toBe('rate_limited')
    expect(onDrop).toHaveBeenCalledWith('rate_limited')
    await reporter.capture(new Error('server still reports'))
    expect(sent).toHaveLength(2)
  })
})
