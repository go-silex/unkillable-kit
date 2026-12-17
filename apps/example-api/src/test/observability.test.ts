import { createDb, type KitD1Database } from '@kit/db'
import { createOtelIngestApp } from '@kit/otel/hono'
import { createOtelIngestKey, listOtelEvents } from '@kit/otel/repos'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { schema } from '../db/schema'
import { onError } from '../middleware/error-handler'
import { requestIdMiddleware } from '../middleware/request-id'
import { DEMO_EMAIL } from '../seed/demo-data'
import { TENANCY_PASSWORD } from '../seed/tenancy-data'
import { mintApiKey } from '../services/auth'
import type { AppEnv } from '../types'
import { type ApiEnv, bearerHeaders, createSeededDemoApi, TEST_ORIGIN } from './api-fixture'
import { businessSessionCookie } from './business-session.test-support'

const ORG = 'org_acme'
const FIXTURE = 'diagnostic-fixture-a90c37'
const RELAY = '/api/observability/exceptions'
const LOGS_URL = 'http://127.0.0.1:8787/v1/logs'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Route the exporter's `fetch` into a local `@kit/otel` ingest on the same in-memory D1. */
async function withLocalOtel(env: ApiEnv, extra: Record<string, string> = {}) {
  const d1 = env.DB as unknown as KitD1Database
  const { plaintextKey } = await createOtelIngestKey(d1, {
    orgId: ORG,
    name: 'exceptions',
    nowMs: 1,
  })
  const ingest = createOtelIngestApp({ getDb: () => d1 })
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    ingest.request(String(url), init),
  )
  vi.stubGlobal('fetch', fetch)
  const configured = {
    ...env,
    OBSERVABILITY_OTLP_LOGS_ENDPOINT: LOGS_URL,
    OBSERVABILITY_OTLP_KEY: plaintextKey,
    ...extra,
  }
  const events = async () =>
    (await listOtelEvents(d1, { orgId: ORG, eventName: 'kit.exception' })).items
  return { configured, fetch, events }
}

function failingApp() {
  const app = new Hono<AppEnv>()
  app.use('*', requestIdMiddleware)
  app.onError(onError)
  const boom = () => {
    const error = new TypeError(FIXTURE)
    error.stack = FIXTURE
    throw error
  }
  app.get('/boom', boom)
  app.post(RELAY, boom)
  return app
}

async function relay(env: Record<string, unknown>, cookie: string, body: string, headers = {}) {
  const { app } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
  return app.request(
    RELAY,
    {
      method: 'POST',
      headers: { cookie, Origin: TEST_ORIGIN, 'content-type': 'application/json', ...headers },
      body,
    },
    env,
  )
}

const VALID = JSON.stringify({ reports: [{ errorType: 'TypeError', location: 'web.route-error' }] })

describe('server exception capture', () => {
  it('changes nothing when export is not configured', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await failingApp().request(
      '/boom',
      { headers: { 'x-request-id': 'req_optout_000001' } },
      { ENVIRONMENT: 'test' },
    )
    expect(res.status).toBe(500)
    expect(res.headers.get('x-request-id')).toBe('req_optout_000001')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('exports a handled 500 through @kit/otel and keeps the response', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, events } = await withLocalOtel(env)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await failingApp().request(
      '/boom',
      { headers: { 'x-request-id': 'req_capture_000001' } },
      configured,
    )
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
      requestId: 'req_capture_000001',
    })
    await vi.waitFor(async () => expect(await events()).toHaveLength(1))
    const [event] = await events()
    expect(event).toMatchObject({
      eventName: 'kit.exception',
      serviceName: 'example-api',
      serviceVersion: 'unversioned',
      errorType: 'TypeError',
      errorMessage: null,
      success: false,
      bodyText: null,
    })
    expect(event!.attributes).toMatchObject({
      'deployment.environment.name': 'test',
      'kit.runtime': 'server',
      'kit.fingerprint': expect.stringMatching(/^[0-9a-f]{32}$/),
    })
    expect(JSON.stringify(event)).not.toContain(FIXTURE)
  })

  it('does not report client errors', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalOtel(env)
    const { app } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await app.request('/api/me', {}, configured)).status).toBe(401)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    ['a partial configuration', { OBSERVABILITY_OTLP_LOGS_ENDPOINT: LOGS_URL }],
    [
      'a Kit API key instead of an ingest key',
      {
        OBSERVABILITY_OTLP_LOGS_ENDPOINT: LOGS_URL,
        OBSERVABILITY_OTLP_KEY: `sk_${'a'.repeat(48)}`,
      },
    ],
    [
      'a collector base URL',
      {
        OBSERVABILITY_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:8787/',
        OBSERVABILITY_OTLP_KEY: `otlp_${'a'.repeat(48)}`,
      },
    ],
  ])('fails closed on %s', async (_name, settings) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await failingApp().request('/boom', {}, { ENVIRONMENT: 'test', ...settings })
    expect(res.status).toBe(500)
    expect(fetch).not.toHaveBeenCalled()
    expect(warn.mock.calls.flat().join(' ')).toContain('exception_export_config_invalid')
  })

  it('does not report a failure of the relay request itself', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalOtel(env, { OBSERVABILITY_BROWSER_INTAKE: 'true' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await failingApp().request(RELAY, { method: 'POST' }, configured)
    expect(res.status).toBe(500)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reports a sign-in failure that Better Auth handled internally', async () => {
    const { app, env } = await createSeededDemoApi({ seed: { notes: false, environment: 'test' } })
    await env.DB.exec(
      "CREATE TRIGGER reject_session_capture BEFORE INSERT ON \"session\" WHEN NEW.user_id = 'user_staff' BEGIN SELECT RAISE(ABORT, 'session_insert_rejected'); END;",
    )
    const { configured, events } = await withLocalOtel(env)
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation(() => {})
    }
    const res = await app.request(
      '/api/auth/sign-in/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: TEST_ORIGIN },
        body: JSON.stringify({ email: 'staff@kit.local', password: TENANCY_PASSWORD }),
      },
      configured,
    )
    expect(res.status).toBe(500)
    expect(res.headers.get('x-request-id')).toMatch(/^req_/)
    await vi.waitFor(async () => expect(await events()).toHaveLength(1))
    const [event] = await events()
    expect(event).toMatchObject({ serviceName: 'example-api', errorType: 'Opaque', userId: null })
    expect(event!.attributes).toMatchObject({ 'kit.runtime': 'server', 'kit.location': 'api.auth' })
  })
})

describe('browser relay', () => {
  it('relays a session report through @kit/otel with browser attribution', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, events } = await withLocalOtel(env, {
      OBSERVABILITY_BROWSER_INTAKE: 'true',
    })
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    const res = await relay(configured, cookie, VALID, { 'x-request-id': 'req_relay_00000001' })
    expect(res.status).toBe(202)
    expect(res.headers.get('x-request-id')).toBe('req_relay_00000001')
    expect(await res.json()).toEqual({ ok: true, requestId: 'req_relay_00000001' })
    await vi.waitFor(async () => expect(await events()).toHaveLength(1))
    const [event] = await events()
    expect(event).toMatchObject({
      serviceName: 'example-web',
      errorType: 'TypeError',
      success: false,
    })
    expect(event!.attributes).toMatchObject({
      'kit.runtime': 'browser',
      'kit.location': 'web.route-error',
    })
    expect(event!.userId).toBeNull()
    expect(event!.userEmail).toBeNull()
  })

  it('is closed when export or the relay is not enabled', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    expect((await relay(env, cookie, VALID)).status).toBe(404)
    const { configured, fetch } = await withLocalOtel(env)
    expect((await relay(configured, cookie, VALID)).status).toBe(404)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('requires a browser session from an allowed origin', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalOtel(env, { OBSERVABILITY_BROWSER_INTAKE: 'true' })
    const { app } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    const db = createDb(env.DB as unknown as D1Database, schema)
    const key = await mintApiKey(db, 'user_staff', { organizationId: ORG, scopes: ['write'] })
    const post = (headers: Record<string, string>) =>
      app.request(RELAY, { method: 'POST', headers, body: VALID }, configured)
    expect((await post({ 'content-type': 'application/json', Origin: TEST_ORIGIN })).status).toBe(
      401,
    )
    expect((await post(bearerHeaders(key.key, ORG))).status).toBe(403)
    expect((await post({ cookie, 'content-type': 'application/json' })).status).toBe(403)
    expect(
      (
        await post({
          cookie,
          'content-type': 'application/json',
          Origin: 'https://evil.example.test',
        })
      ).status,
    ).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([
    [400, JSON.stringify({ reports: [{ errorType: 'TypeError', message: FIXTURE }] }), {}],
    [400, JSON.stringify({ reports: [{ errorType: 'TypeError' }], url: FIXTURE }), {}],
    [400, VALID, { 'content-type': 'text/plain' }],
    [413, JSON.stringify({ reports: [{ errorType: 'Error' }], pad: 'x'.repeat(4096) }), {}],
  ])('answers %i to invalid intake without exporting', async (status, body, headers) => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured, fetch } = await withLocalOtel(env, { OBSERVABILITY_BROWSER_INTAKE: 'true' })
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const res = await relay(configured, cookie, body, headers)
    expect(res.status).toBe(status)
    expect(await res.text()).not.toContain(FIXTURE)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('answers 429 while every export slot is busy', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const { configured } = await withLocalOtel(env, { OBSERVABILITY_BROWSER_INTAKE: 'true' })
    let release!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => {
      release = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() => pending),
    )
    const cookie = await businessSessionCookie(env, DEMO_EMAIL)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 4; i += 1) expect((await relay(configured, cookie, VALID)).status).toBe(202)
    const res = await relay(configured, cookie, VALID)
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    release(new Response(null, { status: 200 }))
  })
})
