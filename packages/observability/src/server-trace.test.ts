import { describe, expect, it, vi } from 'vitest'
import { createTracer, type TraceDropReason, type TracerOptions } from './server-trace'

const KEY = 'otlp_fixture_ingest_key_00000000'
const ENDPOINT = 'https://telemetry.example.test/v1/traces'
const API = 'https://api.example.test'
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const PARENT = '00f067aa0ba902b7'
const INCOMING = `00-${TRACE}-${PARENT}-01`
const SECRET_PATH = '/accounts/fixture-secret-path'
const SECRET_QUERY = 'token=fixture-secret-query'
const SECRET_HEADER = 'fixture-secret-header-value'
const SECRET_MESSAGE = 'fixture-secret-error-message'

interface Span {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  status: { code: number }
  attributes: Array<{ key: string; value: Record<string, string> }>
}

interface Exported {
  init: RequestInit
  rawBody: string
  spans: Span[]
  resource: Array<{ key: string; value: Record<string, string> }>
}

interface Hop {
  url: string
  method: string
  headers: Headers
  body: string | null
}

type Responder = (hop: Hop, index: number) => Response | Promise<Response>

function attrs(span: Span): Record<string, string> {
  return Object.fromEntries(
    span.attributes.map(({ key, value }) => [key, Object.values(value)[0]!]),
  )
}

function parseExport(init: RequestInit): Exported {
  const rawBody = String(init.body)
  const body = JSON.parse(rawBody)
  return {
    init,
    rawBody,
    spans: body.resourceSpans[0].scopeSpans[0].spans,
    resource: body.resourceSpans[0].resource.attributes,
  }
}

async function readHop(input: RequestInfo | URL, init?: RequestInit): Promise<Hop> {
  if (!(input instanceof Request) && !URL.canParse(String(input))) {
    return {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: null,
    }
  }
  const request = new Request(input, init)
  const body = request.body ? await request.text() : null
  return { url: request.url, method: request.method, headers: request.headers, body }
}
function harness(
  overrides: Partial<TracerOptions> = {},
  options: { exportResponse?: () => Response | Promise<Response>; respond?: Responder } = {},
) {
  const exports: Exported[] = []
  const hops: Hop[] = []
  const onDrop = vi.fn<(reason: TraceDropReason) => void>()
  let clock = 1_700_000_000_000
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === ENDPOINT) {
      exports.push(parseExport(init!))
      return options.exportResponse?.() ?? new Response('{}', { status: 200 })
    }
    const hop = await readHop(input, init)
    hops.push(hop)
    return options.respond ? options.respond(hop, hops.length - 1) : new Response('ok')
  })
  const tracer = createTracer({
    endpoint: ENDPOINT,
    ingestKey: KEY,
    environment: 'test',
    service: { serviceName: 'example-api', serviceVersion: 'v1' },
    browser: { serviceName: 'example-web', serviceVersion: 'v1' },
    sampleRatio: 1,
    propagateTo: [API],
    fetch: fetchImpl as typeof fetch,
    now: () => {
      clock += 5
      return clock
    },
    onDrop,
    ...overrides,
  })
  return { tracer, exports, hops, onDrop, fetchImpl }
}

function incoming(traceparent?: string, url = `${API}/route`) {
  return new Request(url, {
    method: 'GET',
    headers: traceparent ? { traceparent } : {},
  })
}

function server(spans: Span[]) {
  return spans.find((span) => span.name === 'http.server')!
}

describe('createTracer server span', () => {
  it('continues a valid incoming trace and parents db and fetch children on the server span', async () => {
    const { tracer, exports } = harness()
    const trace = await tracer.startRequest(incoming(INCOMING))
    expect(trace.context?.traceId).toBe(TRACE)
    await trace.db(async () => 1)
    await trace.fetch(`${API}/upstream`)
    await trace.end({ status: 200 })

    expect(exports).toHaveLength(1)
    const spans = exports[0]!.spans
    expect(spans).toHaveLength(3)
    const root = server(spans)
    expect(root.traceId).toBe(TRACE)
    expect(root.parentSpanId).toBe(PARENT)
    expect(root.spanId).toBe(trace.context?.spanId)
    expect(root.kind).toBe(2)
    expect(root.status.code).toBe(0)
    expect(attrs(root)).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': '200',
    })
    const children = spans.filter((span) => span !== root)
    expect(children.map((span) => span.name).sort()).toEqual(['db', 'http.client'])
    for (const child of children) {
      expect(child.traceId).toBe(TRACE)
      expect(child.parentSpanId).toBe(root.spanId)
      expect(child.kind).toBe(3)
      expect(child.spanId).not.toBe(root.spanId)
    }
    expect(attrs(children.find((span) => span.name === 'db')!)).toEqual({
      'db.system.name': 'sqlite',
    })
    for (const span of spans) {
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano))
    }
    expect(BigInt(root.endTimeUnixNano)).toBeGreaterThan(BigInt(root.startTimeUnixNano))
  })

  it('exports with the ingest key only in the Authorization header and resource attribution', async () => {
    const { tracer, exports } = harness()
    const trace = await tracer.startRequest(incoming())
    await trace.end({ status: 200 })
    const sent = exports[0]!
    expect(sent.init.method).toBe('POST')
    expect(sent.init.redirect).toBe('manual')
    expect(sent.init.signal).toBeInstanceOf(AbortSignal)
    const headers = new Headers(sent.init.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(headers.get('content-type')).toBe('application/json')
    expect(sent.rawBody).not.toContain(KEY)
    expect(
      Object.fromEntries(sent.resource.map((a) => [a.key, Object.values(a.value)[0]])),
    ).toEqual({
      'service.name': 'example-api',
      'service.version': 'v1',
      'deployment.environment.name': 'test',
    })
  })

  it('starts a fresh trace without a parent for a malformed incoming traceparent', async () => {
    const { tracer, exports } = harness()
    const trace = await tracer.startRequest(incoming(`00-${TRACE.toUpperCase()}-${PARENT}-01`))
    expect(trace.context?.traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(trace.context?.traceId).not.toBe(TRACE)
    await trace.end({ status: 200 })
    const root = exports[0]!.spans[0]!
    expect(root.traceId).toBe(trace.context?.traceId)
    expect(root).not.toHaveProperty('parentSpanId')
  })

  it('marks 5xx and thrown handlers as errors and keeps 4xx unset', async () => {
    const { tracer, exports } = harness()
    await (await tracer.startRequest(incoming())).end({ status: 503 })
    await (await tracer.startRequest(incoming())).end({ error: new Error(SECRET_MESSAGE) })
    await (await tracer.startRequest(incoming())).end({ status: 404 })
    expect(exports.map((e) => e.spans[0]!.status.code)).toEqual([2, 2, 0])
    expect(attrs(exports[0]!.spans[0]!)['http.response.status_code']).toBe('503')
    expect(attrs(exports[1]!.spans[0]!)['http.response.status_code']).toBe('500')
  })

  it('records the method and maps unknown methods to _OTHER', async () => {
    const { tracer, exports } = harness()
    await (await tracer.startRequest(new Request(`${API}/x`, { method: 'PATCH' }))).end({
      status: 200,
    })
    await (await tracer.startRequest(new Request(`${API}/x`, { method: 'PURGE' }))).end({
      status: 200,
    })
    expect(exports.map((e) => attrs(e.spans[0]!)['http.request.method'])).toEqual([
      'PATCH',
      '_OTHER',
    ])
  })

  it('exports once even when end is called twice, and later children are dropped as late', async () => {
    const { tracer, exports, onDrop } = harness()
    const trace = await tracer.startRequest(incoming())
    await trace.end({ status: 200 })
    await trace.end({ status: 200 })
    await trace.db(async () => 1)
    expect(exports).toHaveLength(1)
    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(onDrop).toHaveBeenCalledWith('late_span')
  })
})

describe('trace.db', () => {
  it('returns the result and rethrows the same error object, marking the span as error', async () => {
    const { tracer, exports } = harness()
    const trace = await tracer.startRequest(incoming())
    const result = { rows: [1] }
    await expect(trace.db(async () => result)).resolves.toBe(result)
    const failure = new Error(SECRET_MESSAGE)
    const caught = await trace.db(async () => Promise.reject(failure)).catch((error) => error)
    expect(caught).toBe(failure)
    await trace.end({ status: 200 })
    const dbSpans = exports[0]!.spans.filter((span) => span.name === 'db')
    expect(dbSpans.map((span) => span.status.code)).toEqual([0, 2])
  })

  it('runs unrecorded when the trace is not sampled and still returns the result', async () => {
    const { tracer, exports } = harness({ sampleRatio: 0 })
    const trace = await tracer.startRequest(incoming())
    const result = {}
    await expect(trace.db(async () => result)).resolves.toBe(result)
    await trace.end({ status: 200 })
    expect(exports).toHaveLength(0)
  })
})

describe('trace.fetch propagation', () => {
  it('sends traceparent to an approved origin with the client span id and the sampled flag', async () => {
    const { tracer, hops, exports } = harness()
    const trace = await tracer.startRequest(incoming(INCOMING))
    const response = await trace.fetch(`${API}/upstream`, {
      headers: { 'x-extra': SECRET_HEADER },
      redirect: 'error',
    })
    expect(await response.text()).toBe('ok')
    await trace.end({ status: 200 })
    const client = exports[0]!.spans.find((span) => span.name === 'http.client')!
    expect(hops[0]!.headers.get('traceparent')).toBe(`00-${TRACE}-${client.spanId}-01`)
    expect(client.spanId).not.toBe(trace.context?.spanId)
    expect(hops[0]!.headers.get('x-extra')).toBe(SECRET_HEADER)
    expect(attrs(client)).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': '200',
    })
  })

  it('records an error span for failed upstream status and a thrown fetch, rethrowing the same error', async () => {
    const failure = new TypeError('network down')
    const { tracer, exports } = harness(
      {},
      {
        respond: (hop) => {
          if (hop.url.endsWith('/boom')) throw failure
          return new Response('no', { status: 502 })
        },
      },
    )
    const trace = await tracer.startRequest(incoming())
    expect((await trace.fetch(`${API}/bad`)).status).toBe(502)
    const caught = await trace.fetch(`${API}/boom`).catch((error) => error)
    expect(caught).toBe(failure)
    await trace.end({ status: 200 })
    const clients = exports[0]!.spans.filter((span) => span.name === 'http.client')
    expect(clients.map((span) => span.status.code)).toEqual([2, 2])
    expect(attrs(clients[0]!)['http.response.status_code']).toBe('502')
    expect(attrs(clients[1]!)).not.toHaveProperty('http.response.status_code')
  })

  it('passes a non-approved destination through untouched with no traceparent', async () => {
    const { tracer, fetchImpl, hops } = harness()
    const trace = await tracer.startRequest(incoming(INCOMING))
    const init = { headers: { authorization: 'Bearer fixture' }, redirect: 'manual' as const }
    await trace.fetch('https://other.example.test/x', init)
    expect(fetchImpl).toHaveBeenCalledOnce()
    expect(hops[0]!.url).toBe('https://other.example.test/x')
    expect(hops[0]!.headers.get('authorization')).toBe('Bearer fixture')
    expect(hops[0]!.headers.has('traceparent')).toBe(false)
  })

  it('removes a caller traceparent before an unapproved destination', async () => {
    const { tracer, hops } = harness()
    const trace = await tracer.startRequest(incoming(INCOMING))
    await trace.fetch('https://other.example.test/x', {
      headers: { traceparent: INCOMING, 'x-keep': 'yes' },
    })
    await trace.fetch(
      new Request('https://other.example.test/y', { headers: { traceparent: INCOMING } }),
    )
    expect(hops.map((hop) => hop.headers.has('traceparent'))).toEqual([false, false])
    expect(hops[0]!.headers.get('x-keep')).toBe('yes')
  })

  it('sends a follow-mode request to an approved origin exactly as given, without traceparent', async () => {
    const { tracer, fetchImpl, hops, exports } = harness()
    const trace = await tracer.startRequest(incoming())
    const form = new FormData()
    form.append('file', new Blob(['chunk']), 'fixture.txt')
    const init = { method: 'POST', body: form }
    await trace.fetch(`${API}/upload`, init)
    await trace.fetch(`${API}/page`)
    await trace.end({ status: 200 })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(fetchImpl.mock.calls[0]).toEqual([`${API}/upload`, init])
    expect(fetchImpl.mock.calls[0]![1]).toBe(init)
    expect(fetchImpl.mock.calls[1]![0]).toBe(`${API}/page`)
    expect(fetchImpl.mock.calls[1]![1]).toBeUndefined()
    const boundary = hops[0]!.headers.get('content-type')?.split('boundary=')[1]
    expect(boundary).toBeTruthy()
    expect(hops[0]!.body).toContain(`--${boundary}`)
    expect(hops[0]!.body).toContain('chunk')
    expect(hops.every((hop) => !hop.headers.has('traceparent'))).toBe(true)
    expect(exports[0]!.spans.filter((span) => span.name === 'http.client')).toHaveLength(2)
  })

  it('removes a caller traceparent from a follow-mode request to an approved origin', async () => {
    const { tracer, hops } = harness()
    const trace = await tracer.startRequest(incoming())
    await trace.fetch(`${API}/x`, { headers: { traceparent: INCOMING, 'x-keep': 'yes' } })
    expect(hops[0]!.headers.has('traceparent')).toBe(false)
    expect(hops[0]!.headers.get('x-keep')).toBe('yes')
  })

  it('does not match origins by prefix, port or scheme', async () => {
    const { tracer, hops } = harness()
    const trace = await tracer.startRequest(incoming())
    await trace.fetch('https://api.example.test.evil.example.test/x')
    await trace.fetch('https://api.example.test:8443/x')
    await trace.fetch('http://api.example.test/x')
    expect(hops.every((hop) => !hop.headers.has('traceparent'))).toBe(true)
  })

  it('propagates the unsampled flag but exports nothing when the ratio is 0', async () => {
    const { tracer, hops, exports } = harness({ sampleRatio: 0 })
    const trace = await tracer.startRequest(incoming(INCOMING))
    expect(trace.context).toBeNull()
    await trace.fetch(`${API}/upstream`, { redirect: 'manual' })
    await trace.end({ status: 500 })
    expect(hops[0]!.headers.get('traceparent')).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-00$`))
    expect(exports).toHaveLength(0)
  })
})

describe('trace.fetch redirect modes', () => {
  const redirect = (): Response =>
    new Response(null, { status: 307, headers: { location: 'https://other.example.test/x' } })

  it('returns a redirect untouched for redirect: manual, sending traceparent only to the first hop', async () => {
    const { tracer, hops } = harness({}, { respond: redirect })
    const trace = await tracer.startRequest(incoming())
    const request = new Request(`${API}/submit`, {
      method: 'POST',
      body: '{"fixture":1}',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
    })
    const response = await trace.fetch(request)
    expect(response.status).toBe(307)
    expect(hops).toHaveLength(1)
    expect(hops[0]!.body).toBe('{"fixture":1}')
    expect(hops[0]!.headers.get('content-type')).toBe('application/json')
    expect(hops[0]!.headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  })

  it('passes the caller arguments with only traceparent changed, keeping every other option', async () => {
    const failure = new TypeError('redirect refused')
    const { tracer, fetchImpl } = harness({}, { respond: () => Promise.reject(failure) })
    const trace = await tracer.startRequest(incoming())
    const body = new FormData()
    body.append('file', new Blob(['chunk']), 'fixture.txt')
    // Worker-only options and a redirect mode from the prototype, as RequestInit allows.
    const init = Object.assign(Object.create({ redirect: 'error' }), {
      method: 'POST',
      body,
      headers: { 'x-keep': 'yes', traceparent: INCOMING },
      cf: { cacheTtl: 5 },
      encodeResponseBody: 'manual',
    }) as RequestInit & { cf: unknown; encodeResponseBody: string }
    await expect(trace.fetch(`${API}/start`, init)).rejects.toBe(failure)
    const [sentInput, sentInit] = fetchImpl.mock.calls[0]! as [string, typeof init]
    expect(sentInput).toBe(`${API}/start`)
    expect(sentInit.redirect).toBe('error')
    expect(sentInit.method).toBe('POST')
    expect(sentInit.body).toBe(body)
    expect(sentInit.cf).toEqual({ cacheTtl: 5 })
    expect(sentInit.encodeResponseBody).toBe('manual')
    const headers = new Headers(sentInit.headers)
    expect(headers.get('x-keep')).toBe('yes')
    expect(headers.get('traceparent')).not.toBe(INCOMING)
    expect(headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(init.headers).toEqual({ 'x-keep': 'yes', traceparent: INCOMING })
  })

  it('keeps a Request input as the object sent, overriding only its headers', async () => {
    const { tracer, fetchImpl, hops } = harness()
    const trace = await tracer.startRequest(incoming())
    const request = new Request(`${API}/submit`, {
      method: 'PUT',
      body: '{"fixture":3}',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
    })
    await trace.fetch(request)
    expect(fetchImpl.mock.calls[0]![0]).toBe(request)
    expect(hops[0]!.body).toBe('{"fixture":3}')
    expect(hops[0]!.headers.get('content-type')).toBe('application/json')
    expect(hops[0]!.headers.has('traceparent')).toBe(true)
  })

  it('leaves invalid headers to fetch, passing the caller arguments as given', async () => {
    const { tracer, fetchImpl } = harness()
    const trace = await tracer.startRequest(incoming())
    const init = { redirect: 'manual', headers: [['bad header', 'x']] } as RequestInit
    await expect(trace.fetch(`${API}/x`, init)).rejects.toThrow(/bad header/)
    expect(fetchImpl.mock.calls[0]![1]).toBe(init)
  })

  it('leaves an invalid URL to fetch, rethrowing its rejection and recording an error span', async () => {
    const failure = new TypeError('Invalid URL')
    const { tracer, fetchImpl, exports } = harness(
      {},
      {
        respond: (hop) => {
          if (hop.url === 'not a url') throw failure
          return new Response('ok')
        },
      },
    )
    const trace = await tracer.startRequest(incoming())
    await expect(trace.fetch('not a url', { redirect: 'manual' })).rejects.toBe(failure)
    expect(fetchImpl.mock.calls[0]).toEqual(['not a url', { redirect: 'manual' }])
    await trace.end({ status: 200 })
    const client = exports[0]!.spans.find((span) => span.name === 'http.client')!
    expect(client.status.code).toBe(2)
  })
})

describe('concurrent requests', () => {
  it('never mix trace ids or children across interleaved requests', async () => {
    const { tracer, exports } = harness({ maxInFlight: 16 })
    const ids = Array.from({ length: 6 }, (_, i) => `${(i + 1).toString(16).repeat(32)}`)
    await Promise.all(
      ids.map(async (traceId, i) => {
        const trace = await tracer.startRequest(incoming(`00-${traceId}-${PARENT}-01`))
        await Promise.all([
          trace.db(async () => {
            for (let tick = 0; tick < 6 - i; tick += 1) await Promise.resolve()
          }),
          trace.fetch(`${API}/u${i}`),
        ])
        await trace.end({ status: 200 })
      }),
    )
    expect(exports).toHaveLength(6)
    expect(new Set(exports.map((e) => server(e.spans).traceId))).toEqual(new Set(ids))
    for (const { spans } of exports) {
      const root = server(spans)
      expect(spans).toHaveLength(3)
      for (const span of spans) expect(span.traceId).toBe(root.traceId)
      for (const child of spans.filter((span) => span !== root)) {
        expect(child.parentSpanId).toBe(root.spanId)
      }
    }
  })
})

describe('limits and failure isolation', () => {
  it('caps children at maxSpansPerTrace and reports span_limit, keeping the app result', async () => {
    const { tracer, exports, onDrop } = harness({ maxSpansPerTrace: 3 })
    const trace = await tracer.startRequest(incoming())
    const results = [await trace.db(async () => 'a'), await trace.db(async () => 'b')]
    expect(results).toEqual(['a', 'b'])
    expect(await trace.db(async () => 'c')).toBe('c')
    await trace.end({ status: 200 })
    expect(exports[0]!.spans).toHaveLength(3)
    expect(onDrop).toHaveBeenCalledWith('span_limit')
  })

  it('counts concurrent children at their start and never propagates a dropped span id', async () => {
    const { tracer, exports, hops, onDrop } = harness({ maxSpansPerTrace: 3 })
    const trace = await tracer.startRequest(incoming())
    const fetchNoRedirect = (path: string) => trace.fetch(`${API}${path}`, { redirect: 'error' })
    await Promise.all([fetchNoRedirect('/a'), fetchNoRedirect('/b'), fetchNoRedirect('/c')])
    await trace.end({ status: 200 })
    const exported = new Set(exports[0]!.spans.map((span) => span.spanId))
    const propagated = hops
      .map((hop) => hop.headers.get('traceparent')?.split('-')[2])
      .filter((id) => id !== undefined)
    expect(exports[0]!.spans).toHaveLength(3)
    expect(propagated).toHaveLength(3)
    expect(propagated.every((id) => exported.has(id) || id === trace.context?.spanId)).toBe(true)
    expect(onDrop).toHaveBeenCalledWith('span_limit')
  })

  it('reports rate_limited once spansPerMinute is spent and recovers in the next window', async () => {
    let t = 1_700_000_000_000
    const { tracer, exports, onDrop } = harness({ spansPerMinute: 2, now: () => t })
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    expect(exports).toHaveLength(2)
    expect(onDrop).toHaveBeenCalledWith('rate_limited')
    t += 60_000
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    expect(exports).toHaveLength(3)
  })

  it('reports overloaded when every export slot is busy', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { tracer, onDrop } = harness(
      { maxInFlight: 1 },
      { exportResponse: () => gate.then(() => new Response('{}')) },
    )
    const first = (await tracer.startRequest(incoming())).end({ status: 200 })
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    expect(onDrop).toHaveBeenCalledWith('overloaded')
    release()
    await first
  })

  it('reports too_large without sending when the body exceeds maxExportBytes', async () => {
    const { tracer, exports, onDrop } = harness({ maxExportBytes: 50 })
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    expect(exports).toHaveLength(0)
    expect(onDrop).toHaveBeenCalledWith('too_large')
  })

  it('reports export_failed and resolves when the export rejects or answers 500', async () => {
    const down = harness({}, { exportResponse: () => Promise.reject(new Error(SECRET_MESSAGE)) })
    await expect(
      (await down.tracer.startRequest(incoming())).end({ status: 200 }),
    ).resolves.toBeUndefined()
    expect(down.onDrop).toHaveBeenCalledWith('export_failed')

    const failing = harness({}, { exportResponse: () => new Response('x', { status: 500 }) })
    await expect(
      (await failing.tracer.startRequest(incoming())).end({ status: 200 }),
    ).resolves.toBeUndefined()
    expect(failing.onDrop).toHaveBeenCalledWith('export_failed')
  })

  it('does not let a throwing onDrop break the request', async () => {
    const { tracer } = harness(
      {
        onDrop: () => {
          throw new Error('hook')
        },
      },
      { exportResponse: () => new Response('x', { status: 500 }) },
    )
    await expect(
      (await tracer.startRequest(incoming())).end({ status: 200 }),
    ).resolves.toBeUndefined()
  })

  it('reports export_rejected on partialSuccess.rejectedSpans', async () => {
    const { tracer, onDrop } = harness(
      {},
      {
        exportResponse: () =>
          new Response(JSON.stringify({ partialSuccess: { rejectedSpans: '1' } }), { status: 200 }),
      },
    )
    await (await tracer.startRequest(incoming())).end({ status: 200 })
    expect(onDrop).toHaveBeenCalledWith('export_rejected')
  })

  it('resolves at timeoutMs but holds the slot while a transport ignoring the abort is pending', async () => {
    let settle = () => {}
    const stuck = harness({ timeoutMs: 20, maxInFlight: 1 })
    stuck.fetchImpl.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          settle = () => resolve(new Response('{}'))
        }),
    )
    await (await stuck.tracer.startRequest(incoming())).end({ status: 200 })
    expect(stuck.onDrop).toHaveBeenCalledWith('export_failed')
    await (await stuck.tracer.startRequest(incoming())).end({ status: 200 })
    expect(stuck.onDrop).toHaveBeenCalledWith('overloaded')
    expect(stuck.fetchImpl).toHaveBeenCalledTimes(1)
    settle()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await (await stuck.tracer.startRequest(incoming())).end({ status: 200 })
    expect(stuck.exports).toHaveLength(1)
  })

  it('aborts a hanging export at timeoutMs', async () => {
    // Real AbortSignal.timeout: the platform timer is what is under test.
    const hanging = harness({ timeoutMs: 20 })
    let signal: AbortSignal | undefined
    hanging.fetchImpl.mockImplementation(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init!.signal!
          signal.addEventListener('abort', () => reject(signal!.reason))
        }),
    )
    await (await hanging.tracer.startRequest(incoming())).end({ status: 200 })
    expect(signal?.aborted).toBe(true)
    expect(hanging.onDrop).toHaveBeenCalledWith('export_failed')
  })
})

describe('export privacy', () => {
  it('never exports URLs, paths, queries, header values, the key or error messages', async () => {
    const { tracer, exports } = harness()
    const request = new Request(`${API}${SECRET_PATH}?${SECRET_QUERY}`, {
      method: 'POST',
      headers: {
        traceparent: INCOMING,
        authorization: `Bearer ${SECRET_HEADER}`,
        cookie: `session=${SECRET_HEADER}`,
        'x-custom': SECRET_HEADER,
      },
      body: SECRET_MESSAGE,
    })
    const trace = await tracer.startRequest(request)
    await trace
      .db(async () => {
        throw new Error(SECRET_MESSAGE)
      })
      .catch(() => undefined)
    await trace.fetch(`${API}${SECRET_PATH}?${SECRET_QUERY}`, {
      headers: { 'x-custom': SECRET_HEADER },
    })
    await trace.end({ error: new Error(SECRET_MESSAGE) })
    const body = exports[0]!.rawBody
    for (const forbidden of [
      SECRET_PATH,
      SECRET_QUERY,
      'example.test',
      SECRET_HEADER,
      SECRET_MESSAGE,
      KEY,
      'secret',
    ]) {
      expect(body).not.toContain(forbidden)
    }
  })
})

describe('createTracer configuration', () => {
  const base = {
    endpoint: ENDPOINT,
    ingestKey: KEY,
    environment: 'test',
    service: { serviceName: 'example-api', serviceVersion: 'v1' },
    sampleRatio: 1,
  }

  it('exports through the global fetch when no transport is given', async () => {
    const globalFetch = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', globalFetch)
    try {
      const tracer = createTracer(base)
      await (await tracer.startRequest(incoming())).end({ status: 200 })
      expect(globalFetch).toHaveBeenCalledWith(
        ENDPOINT,
        expect.objectContaining({ method: 'POST' }),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('accepts a loopback http endpoint and approved origin', () => {
    expect(() =>
      createTracer({
        ...base,
        endpoint: 'http://localhost:4318/v1/traces',
        propagateTo: ['http://127.0.0.1:8787'],
      }),
    ).not.toThrow()
  })

  it.each([
    ['logs endpoint', { endpoint: 'https://telemetry.example.test/v1/logs' }],
    ['plain http endpoint', { endpoint: 'http://telemetry.example.test/v1/traces' }],
    ['endpoint with credentials', { endpoint: 'https://u:p@telemetry.example.test/v1/traces' }],
    ['not a url', { endpoint: 'nope' }],
    ['ratio above 1', { sampleRatio: 1.5 }],
    ['negative ratio', { sampleRatio: -0.1 }],
    ['NaN ratio', { sampleRatio: Number.NaN }],
    ['origin with a path', { propagateTo: ['https://api.example.test/v1'] }],
    ['origin with trailing slash', { propagateTo: ['https://api.example.test/'] }],
    ['http non-loopback origin', { propagateTo: ['http://api.example.test'] }],
    ['origin not a url', { propagateTo: ['api.example.test'] }],
    ['short key', { ingestKey: 'short' }],
    ['bad db system', { dbSystem: 'not valid!' }],
  ])('rejects %s without echoing the key', (_name, override) => {
    let message = ''
    try {
      createTracer({ ...base, ...override } as TracerOptions)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).not.toBe('')
    expect(message).not.toContain(KEY)
  })

  it('never puts a bad key in the error message', () => {
    const bad = 'bad key with spaces and fixture-secret'
    expect(() => createTracer({ ...base, ingestKey: bad })).toThrow(/Invalid/)
    try {
      createTracer({ ...base, ingestKey: bad })
    } catch (error) {
      expect((error as Error).message).not.toContain('fixture-secret')
    }
  })
})

describe('relayBrowserSpans', () => {
  const BROWSER_TRACE = 'a'.repeat(32)
  const wire = (overrides: Record<string, unknown> = {}) => ({
    traceId: BROWSER_TRACE,
    spanId: 'b'.repeat(16),
    method: 'GET',
    status: 200,
    durationMs: 40,
    ageMs: 100,
    ...overrides,
  })
  const relay = (body: unknown, headers: Record<string, string> = {}) =>
    new Request(`${API}/api/observability/traces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })

  it('answers disabled without browser attribution', async () => {
    const { tracer, exports } = harness({ browser: undefined })
    expect(await tracer.relayBrowserSpans(relay({ spans: [wire()] }))).toEqual({
      outcome: 'disabled',
    })
    expect(exports).toHaveLength(0)
  })

  it('exports an accepted span under the browser attribution on the server clock', async () => {
    const { tracer, exports } = harness({ now: () => 1_700_000_000_000 })
    const result = await tracer.relayBrowserSpans(relay({ spans: [wire()] }))
    expect(result.outcome).toBe('accepted')
    if (result.outcome === 'accepted') await result.delivery
    expect(exports).toHaveLength(1)
    const names = Object.fromEntries(
      exports[0]!.resource.map((a) => [a.key, Object.values(a.value)[0]]),
    )
    expect(names['service.name']).toBe('example-web')
    const [span] = exports[0]!.spans
    expect(span!.traceId).toBe(BROWSER_TRACE)
    expect(span!.spanId).toBe('b'.repeat(16))
    expect(span).not.toHaveProperty('parentSpanId')
    expect(span!.kind).toBe(3)
    expect(span!.endTimeUnixNano).toBe(String((1_700_000_000_000 - 100) * 1_000_000))
    expect(span!.startTimeUnixNano).toBe(String((1_700_000_000_000 - 100 - 40) * 1_000_000))
    expect(attrs(span!)).toEqual({
      'http.request.method': 'GET',
      'http.response.status_code': '200',
    })
  })

  it('marks status 0 and 4xx/5xx as errors and omits the status attribute for 0', async () => {
    const { tracer, exports } = harness()
    const result = await tracer.relayBrowserSpans(
      relay({
        spans: [
          wire({ status: 0 }),
          wire({ spanId: 'c'.repeat(16), status: 404 }),
          wire({ spanId: 'd'.repeat(16), status: 302 }),
        ],
      }),
    )
    if (result.outcome === 'accepted') await result.delivery
    const [zero, notFound, redirect] = exports[0]!.spans
    expect([zero!.status.code, notFound!.status.code, redirect!.status.code]).toEqual([2, 2, 0])
    expect(attrs(zero!)).not.toHaveProperty('http.response.status_code')
  })

  it('accepts but does not export spans of an unsampled trace', async () => {
    const { tracer, exports, onDrop } = harness({ sampleRatio: 0 })
    const result = await tracer.relayBrowserSpans(relay({ spans: [wire()] }))
    expect(result.outcome).toBe('accepted')
    if (result.outcome === 'accepted') await result.delivery
    expect(exports).toHaveLength(0)
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('samples browser and server spans of one trace alike, keyed by a server secret', async () => {
    // Ids whose last 32 bits are zero: a public threshold on the id would record all of them.
    const ids = Array.from(
      { length: 100 },
      (_, i) => `${(i + 1).toString(16).padStart(24, '0')}00000000`,
    )
    const { tracer, exports } = harness({
      sampleRatio: 0.2,
      maxInFlight: 500,
      spansPerMinute: 10_000,
      browserSpansPerMinute: 10_000,
    })
    const serverSampled = new Set<string>()
    for (const id of ids) {
      const trace = await tracer.startRequest(incoming(`00-${id}-${PARENT}-01`))
      if (trace.context) serverSampled.add(id)
      await trace.end({ status: 200 })
    }
    const before = exports.length
    for (const id of ids) {
      const result = await tracer.relayBrowserSpans(relay({ spans: [wire({ traceId: id })] }))
      if (result.outcome === 'accepted') await result.delivery
    }
    const relayed = new Set(exports.slice(before).flatMap((e) => e.spans.map((s) => s.traceId)))
    expect(relayed).toEqual(serverSampled)
    expect(serverSampled.size).toBeGreaterThan(0)
    expect(serverSampled.size).toBeLessThan(50)
  })

  it.each([
    ['extra top-level field', { spans: [wire()], extra: 1 }],
    ['extra span field', { spans: [wire({ url: 'https://api.example.test/x' })] }],
    ['empty spans', { spans: [] }],
    ['too many spans', { spans: Array.from({ length: 11 }, () => wire()) }],
    ['uppercase trace id', { spans: [wire({ traceId: 'A'.repeat(32) })] }],
    ['zero trace id', { spans: [wire({ traceId: '0'.repeat(32) })] }],
    ['zero span id', { spans: [wire({ spanId: '0'.repeat(16) })] }],
    ['short span id', { spans: [wire({ spanId: 'b'.repeat(15) })] }],
    ['unknown method', { spans: [wire({ method: 'PURGE' })] }],
    ['status 99', { spans: [wire({ status: 99 })] }],
    ['status 600', { spans: [wire({ status: 600 })] }],
    ['fractional duration', { spans: [wire({ durationMs: 1.5 })] }],
    ['negative age', { spans: [wire({ ageMs: -1 })] }],
    ['duration too long', { spans: [wire({ durationMs: 300_001 })] }],
    ['age too old', { spans: [wire({ ageMs: 600_001 })] }],
    ['not json', 'not json'],
    ['array root', [wire()]],
  ])('rejects %s as invalid', async (_name, body) => {
    const { tracer, exports } = harness()
    expect(await tracer.relayBrowserSpans(relay(body))).toEqual({ outcome: 'invalid' })
    expect(exports).toHaveLength(0)
  })

  it('rejects a wrong content type and an oversized body', async () => {
    const { tracer } = harness()
    expect(
      await tracer.relayBrowserSpans(
        new Request(`${API}/t`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({ spans: [wire()] }),
        }),
      ),
    ).toEqual({ outcome: 'unsupported_media_type' })
    expect(
      await tracer.relayBrowserSpans(
        relay(JSON.stringify({ spans: [wire()], pad: 'x'.repeat(3000) })),
      ),
    ).toEqual({ outcome: 'too_large' })
  })

  it('applies the browser rate limit and reports it', async () => {
    const { tracer, onDrop } = harness({ browserSpansPerMinute: 1, now: () => 1_700_000_000_000 })
    const first = await tracer.relayBrowserSpans(relay({ spans: [wire()] }))
    if (first.outcome === 'accepted') await first.delivery
    expect(await tracer.relayBrowserSpans(relay({ spans: [wire()] }))).toEqual({
      outcome: 'rate_limited',
    })
    expect(onDrop).toHaveBeenCalledWith('rate_limited')
  })

  it('answers sampled and unsampled traces alike under quota and export overload', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { tracer, onDrop } = harness(
      { sampleRatio: 0.5, browserSpansPerMinute: 6, maxInFlight: 1, now: () => 1_700_000_000_000 },
      { exportResponse: () => gate.then(() => new Response('{}')) },
    )
    const ids = Array.from({ length: 40 }, (_, i) => (i + 1).toString(16).padStart(32, '0'))
    const sampled: string[] = []
    const unsampled: string[] = []
    for (const id of ids) {
      const trace = await tracer.startRequest(incoming(`00-${id}-${PARENT}-01`))
      ;(trace.context ? sampled : unsampled).push(id)
    }
    const outcome = async (traceId: string) =>
      (await tracer.relayBrowserSpans(relay({ spans: [wire({ traceId })] }))).outcome
    // The first sampled batch takes the only export slot; the next one is dropped silently.
    const first = await tracer.relayBrowserSpans(relay({ spans: [wire({ traceId: sampled[0] })] }))
    expect(first.outcome).toBe('accepted')
    expect(await outcome(sampled[1]!)).toBe('accepted')
    expect(onDrop).toHaveBeenCalledWith('overloaded')
    expect(await outcome(unsampled[0]!)).toBe('accepted')
    expect(
      await tracer.relayBrowserSpans(
        relay({ spans: [wire({ traceId: unsampled[1] }), wire({ traceId: unsampled[2] })] }),
      ),
    ).toMatchObject({ outcome: 'accepted' })
    expect(await outcome(unsampled[3]!)).toBe('accepted')
    expect([await outcome(sampled[2]!), await outcome(unsampled[4]!)]).toEqual([
      'rate_limited',
      'rate_limited',
    ])
    release()
    if (first.outcome === 'accepted') await first.delivery
  })
})
