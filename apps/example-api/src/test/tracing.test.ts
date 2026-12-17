import type { KitD1Database } from '@kit/db'
import { createBrowserTracer } from '@kit/observability/browser-trace'
import { createOtelIngestApp } from '@kit/otel/hono'
import { createOtelIngestKey, getOtelTrace, listOtelEvents } from '@kit/otel/repos'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestTracing, SPAN_RELAY_PATH } from '../lib/tracing'
import { onError } from '../middleware/error-handler'
import { requestIdMiddleware } from '../middleware/request-id'
import { DEMO_EMAIL } from '../seed/demo-data'
import type { AppEnv } from '../types'
import { type ApiEnv, createSeededDemoApi, TEST_ORIGIN } from './api-fixture'
import { businessSessionCookie } from './business-session.test-support'

const ORG = 'org_acme'
const FIXTURE = 'diagnostic-fixture-7c21d4'
const OTLP = 'http://127.0.0.1:8787'
const UPSTREAM = 'https://upstream.example.test'
const OTHER = 'https://other.example.test'
const MISSING_TABLE_QUERY = 'SELECT * FROM missing_fixture_table'
const SERVER_TRACE_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0([01])$/

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface Outbound {
  url: string
  headers: Headers
}

/**
 * Real `@kit/otel` ingest (traces on) on the seeded in-memory D1, plus local synthetic upstreams.
 * Every request leaving the Worker goes through the stubbed global `fetch`.
 */
async function withLocalTelemetry(env: ApiEnv, extra: Record<string, string> = {}) {
  const d1 = env.DB as unknown as KitD1Database
  const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG, name: 'traces', nowMs: 1 })
  const ingest = createOtelIngestApp({ getDb: () => d1, traces: true })
  const outbound: Outbound[] = []
  const exports: string[] = []
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.url.startsWith(OTLP)) {
      exports.push(await request.clone().text())
      return ingest.request(request)
    }
    outbound.push({ url: request.url, headers: request.headers })
    if (request.url === `${UPSTREAM}/hop`) {
      return new Response(null, { status: 302, headers: { location: `${OTHER}/landing` } })
    }
    return new Response('{}', { status: request.url.includes('/unavailable') ? 503 : 200 })
  })
  vi.stubGlobal('fetch', fetch)
  const configured = {
    ...env,
    OBSERVABILITY_OTLP_LOGS_ENDPOINT: `${OTLP}/v1/logs`,
    OBSERVABILITY_OTLP_TRACES_ENDPOINT: `${OTLP}/v1/traces`,
    OBSERVABILITY_OTLP_KEY: plaintextKey,
    OBSERVABILITY_TRACE_SAMPLE_RATIO: '1',
    OBSERVABILITY_TRACE_PROPAGATE_ORIGINS: UPSTREAM,
    OBSERVABILITY_BROWSER_INTAKE: 'true',
    ...extra,
  }
  return { configured, d1, fetch, outbound, exports, ingestKey: plaintextKey }
}

/** A handler using the real tracing middleware, a child D1 query and child outbound calls. */
function tracedApp() {
  const app = new Hono<AppEnv>()
  app.use('*', requestIdMiddleware)
  app.use('*', requestTracing)
  app.onError(onError)
  app.get('/work', async (c) => {
    const trace = c.get('trace')!
    const row = await trace.db(() =>
      c.env.DB.prepare('SELECT 7 AS answer').first<{ answer: number }>(),
    )
    const upstream = await trace.fetch(`${UPSTREAM}/unavailable?token=${FIXTURE}`, {
      headers: { 'x-fixture': FIXTURE },
      redirect: 'manual',
    })
    await trace.fetch(`${OTHER}/elsewhere`)
    return c.json({ answer: row?.answer, upstream: upstream.status })
  })
  app.get('/fail', async (c) => {
    await c.get('trace')!.db(() => c.env.DB.prepare(MISSING_TABLE_QUERY).all())
    return c.json({ unreachable: true })
  })
  app.get('/hop', async (c) => {
    const trace = c.get('trace')!
    const followed = await trace.fetch(`${UPSTREAM}/hop`)
    const manual = await trace.fetch(`${UPSTREAM}/hop`, { redirect: 'manual' })
    return c.json({ followed: followed.status, manual: manual.status })
  })
  return app
}

describe('request tracing round trip', () => {
  it('links browser, server, database and outbound spans and the exception in @kit/otel', async () => {
    const { env, app: api } = await createSeededDemoApi({
      seed: { notes: true, environment: 'test' },
    })
    const { configured, d1, outbound, exports, ingestKey } = await withLocalTelemetry(env)
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    const app = tracedApp()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const browser = createBrowserTracer({
      propagateTo: ['http://api.example.test'],
      fetch: async (input, init) =>
        app.request(input instanceof Request ? input : String(input), init, configured),
      send: async (body) =>
        (
          await api.request(
            SPAN_RELAY_PATH,
            {
              method: 'POST',
              headers: { cookie, Origin: TEST_ORIGIN, 'content-type': 'application/json' },
              body,
            },
            configured,
          )
        ).status,
      target: new EventTarget(),
    })

    // Application results are unchanged by tracing.
    // The API client disables redirect following, so the browser may carry trace context.
    const ok = await browser.fetch('http://api.example.test/work', { redirect: 'error' })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ answer: 7, upstream: 503 })
    const failed = await browser.fetch('http://api.example.test/fail', { redirect: 'error' })
    expect(failed.status).toBe(500)
    expect(await failed.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } })
    await browser.flush()

    // Only the approved origin received trace context.
    const upstream = outbound.find((call) => call.url.startsWith(UPSTREAM))!
    const other = outbound.find((call) => call.url.startsWith(OTHER))!
    expect(other.headers.get('traceparent')).toBeNull()
    const [, traceId, outboundSpanId, flag] = SERVER_TRACE_RE.exec(
      upstream.headers.get('traceparent') ?? '',
    )!
    expect(flag).toBe('1')

    await vi.waitFor(async () => {
      const trace = await getOtelTrace(d1, { orgId: ORG, traceId: traceId! })
      expect(trace.spans).toHaveLength(5)
    })
    const { spans } = await getOtelTrace(d1, { orgId: ORG, traceId: traceId! })
    const browserSpan = spans.find((span) => span.serviceName === 'example-web')!
    const serverSpan = spans.find((span) => span.kind === 'server')!
    const children = spans.filter((span) => span.parentSpanId === serverSpan.spanId)
    expect(browserSpan).toMatchObject({ parentSpanId: null, kind: 'client', httpMethod: 'GET' })
    expect(serverSpan).toMatchObject({
      parentSpanId: browserSpan.spanId,
      serviceName: 'example-api',
      deploymentEnvironment: 'test',
      httpStatusCode: 200,
      statusCode: 'unset',
    })
    expect(children.map((span) => span.operationCategory).sort()).toEqual(['db', 'http', 'http'])
    const outboundSpan = children.find((span) => span.spanId === outboundSpanId)!
    expect(outboundSpan).toMatchObject({ httpStatusCode: 503, statusCode: 'error' })
    for (const span of spans) expect(span.endTimeUs).toBeGreaterThanOrEqual(span.startTimeUs)
    for (const child of children) {
      expect(child.startTimeUs).toBeGreaterThanOrEqual(serverSpan.startTimeUs)
      expect(child.endTimeUs).toBeLessThanOrEqual(serverSpan.endTimeUs)
    }

    // The failing request: error status on the server and database spans, linked exception.
    await vi.waitFor(async () => {
      const page = await listOtelEvents(d1, { orgId: ORG, eventName: 'kit.exception' })
      expect(page.items).toHaveLength(1)
    })
    const [exception] = (await listOtelEvents(d1, { orgId: ORG, eventName: 'kit.exception' })).items
    const failedTraceId = exception!.attributes.trace_id as string
    expect(failedTraceId).toMatch(/^[0-9a-f]{32}$/)
    expect(failedTraceId).not.toBe(traceId)
    await vi.waitFor(async () => {
      const trace = await getOtelTrace(d1, { orgId: ORG, traceId: failedTraceId })
      expect(trace.spans).toHaveLength(3)
    })
    const failedTrace = await getOtelTrace(d1, { orgId: ORG, traceId: failedTraceId })
    const failedServer = failedTrace.spans.find((span) => span.kind === 'server')!
    expect(failedServer).toMatchObject({ statusCode: 'error', httpStatusCode: 500 })
    expect(exception!.attributes.span_id).toBe(failedServer.spanId)
    const failedDb = failedTrace.spans.find((span) => span.operationCategory === 'db')
    expect(failedDb?.statusCode).toBe('error')
    const linked = await listOtelEvents(d1, { orgId: ORG, traceId: failedTraceId })
    expect(linked.items.map((event) => event.id)).toEqual([exception!.id])
    // A trace id is a lookup aid, never an authorization: another Organization sees nothing.
    const foreign = await listOtelEvents(d1, { orgId: 'org_other', traceId: failedTraceId })
    expect(foreign.items).toEqual([])

    // Exports never carry URLs, query strings, headers, SQL or the fixture; the key stays a header.
    for (const body of exports) {
      expect(body).not.toContain(FIXTURE)
      expect(body).not.toContain('example.test')
      expect(body).not.toContain('missing_fixture_table')
      expect(body).not.toContain(ingestKey)
    }
  })

  it('starts a fresh trace for a malformed parent and keeps the request result', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, d1, outbound } = await withLocalTelemetry(env)
    const malformed = `00-${'0'.repeat(32)}-${'ab'.repeat(8)}-01`
    const res = await tracedApp().request(
      '/work',
      { headers: { traceparent: malformed } },
      configured,
    )
    expect(await res.json()).toEqual({ answer: 7, upstream: 503 })
    const [, traceId] = SERVER_TRACE_RE.exec(outbound[0]!.headers.get('traceparent') ?? '')!
    expect(traceId).not.toBe('0'.repeat(32))
    await vi.waitFor(async () => {
      expect((await getOtelTrace(d1, { orgId: ORG, traceId: traceId! })).spans).toHaveLength(4)
    })
    const { spans } = await getOtelTrace(d1, { orgId: ORG, traceId: traceId! })
    expect(spans.find((span) => span.kind === 'server')?.parentSpanId).toBeNull()
  })

  it('records nothing for unsampled traffic and still propagates the decision', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, outbound, fetch } = await withLocalTelemetry(env, {
      OBSERVABILITY_TRACE_SAMPLE_RATIO: '0',
    })
    const res = await tracedApp().request('/work', {}, configured)
    expect(await res.json()).toEqual({ answer: 7, upstream: 503 })
    expect(SERVER_TRACE_RE.exec(outbound[0]!.headers.get('traceparent') ?? '')?.[3]).toBe('0')
    // An unsampled `end` returns before any export, so the response has settled every call.
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith(OTLP))).toBe(false)
  })

  it('sends trace context only where no redirect can carry it elsewhere', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, outbound } = await withLocalTelemetry(env)
    const res = await tracedApp().request('/hop', {}, configured)
    expect(await res.json()).toEqual({ followed: 302, manual: 302 })
    const [followed, manual] = outbound
    expect(followed!.headers.get('traceparent')).toBeNull()
    expect(manual!.headers.get('traceparent')).toMatch(SERVER_TRACE_RE)
    expect(outbound).toHaveLength(2)
  })

  it('keeps the response when the trace receiver fails', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalTelemetry(env)
    const passthrough = fetch.getMockImplementation()!
    fetch.mockImplementation(async (input, init) => {
      if (String(input).endsWith('/v1/traces')) throw new TypeError('receiver unavailable')
      return passthrough(input, init)
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await tracedApp().request('/work', {}, configured)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ answer: 7, upstream: 503 })
    await vi.waitFor(() =>
      expect(JSON.stringify(warn.mock.calls)).toContain('trace_export_dropped'),
    )
  })

  it('changes nothing when tracing is not configured', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const fetch = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetch)
    const app = new Hono<AppEnv>()
    app.use('*', requestIdMiddleware)
    app.use('*', requestTracing)
    app.get('/plain', (c) => c.json({ traced: c.get('trace') !== undefined }))
    const res = await app.request('/plain', { headers: { traceparent: 'garbage' } }, env)
    expect(await res.json()).toEqual({ traced: false })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('span relay', () => {
  const span = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    method: 'GET',
    status: 200,
    durationMs: 12,
    ageMs: 5,
  }
  const body = JSON.stringify({ spans: [span] })

  it('requires a browser session and an allowed origin, and a strict body', async () => {
    const { env, app } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalTelemetry(env)
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    const post = (headers: Record<string, string>, payload = body) =>
      app.request(SPAN_RELAY_PATH, { method: 'POST', headers, body: payload }, configured)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const json = { 'content-type': 'application/json' }
    expect((await post({ ...json, Origin: TEST_ORIGIN })).status).toBe(401)
    expect((await post({ ...json, cookie })).status).toBe(403)
    const headers = { ...json, cookie, Origin: TEST_ORIGIN }
    const extra = JSON.stringify({ spans: [{ ...span, url: FIXTURE }] })
    expect((await post(headers, extra)).status).toBe(400)
    expect(fetch.mock.calls.some(([url]) => String(url).startsWith(OTLP))).toBe(false)
    expect((await post(headers)).status).toBe(202)
  })

  it('answers 404 when tracing or the browser relay is off', async () => {
    const { env, app } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured } = await withLocalTelemetry(env, { OBSERVABILITY_BROWSER_INTAKE: 'false' })
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    const headers = { cookie, Origin: TEST_ORIGIN, 'content-type': 'application/json' }
    const post = (bindings: Record<string, unknown>) =>
      app.request(SPAN_RELAY_PATH, { method: 'POST', headers, body }, bindings)
    expect((await post(env)).status).toBe(404)
    expect((await post(configured)).status).toBe(404)
  })
})
