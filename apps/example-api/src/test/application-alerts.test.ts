import type { KitD1Database } from '@kit/db'
import { createOtelIngestApp } from '@kit/otel/hono'
import { createOtelIngestKey } from '@kit/otel/repos'
import { scheduledApplicationAlerts } from '@kit/production-alerts/application'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onError } from '../middleware/error-handler'
import { requestIdMiddleware } from '../middleware/request-id'
import type { AppEnv } from '../types'
import { createSeededDemoApi } from './api-fixture'

/** Fictitious Organization, labels and channel; Slack is synthetic. */
const ORG = 'org_acme'
const WINDOW_MS = 5 * 60_000
const T0 = Date.parse('2026-12-01T10:00:00.000Z')
const INGEST = 'http://127.0.0.1:8787'
const CONFIG = JSON.stringify({
  evaluator: 'example',
  targets: [
    {
      orgId: ORG,
      service: 'example-api',
      environment: 'test',
      application: 'Exemple API',
      environmentLabel: 'test local',
    },
  ],
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } })
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n)

/** The five aggregate points of one window, as a producer exports them over OTLP. */
function windowMetrics(end: number, http5xx: number) {
  const start = end - WINDOW_MS
  const sum = (name: string, value: number) => ({
    name: `cloudflare.worker.${name}`,
    sum: {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: [
        { asInt: String(value), startTimeUnixNano: nanos(start), timeUnixNano: nanos(end) },
      ],
    },
  })
  const gauge = (name: string, value: number) => ({
    name: `cloudflare.worker.${name}`,
    gauge: { dataPoints: [{ asDouble: value, timeUnixNano: nanos(end) }] },
  })
  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            attribute('service.name', 'example-api'),
            attribute('service.version', 'unversioned'),
            attribute('deployment.environment.name', 'test'),
          ],
        },
        scopeMetrics: [
          {
            metrics: [
              gauge('coverage', 1),
              sum('invocations', 200),
              sum('http_5xx', http5xx),
              sum('failures', 0),
              gauge('wall_ms', 35),
            ],
          },
        ],
      },
    ],
  }
}

describe('scheduled application alerts on example-api', () => {
  it('turns a captured server error into one alert while probes stay healthy, then a recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: T0 + 60_000 })
    const { app, env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const d1 = env.DB as unknown as KitD1Database
    const { plaintextKey } = await createOtelIngestKey(d1, { orgId: ORG, name: 'alerts', nowMs: 1 })
    const ingest = createOtelIngestApp({ getDb: () => d1 })
    const texts: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).startsWith(INGEST)) return ingest.request(String(url), init)
        texts.push(JSON.parse(String(init?.body)).text)
        return Response.json({ ok: true })
      }),
    )
    const exportMetrics = (end: number, http5xx = 0) =>
      ingest.request(`${INGEST}/v1/metrics`, {
        method: 'POST',
        headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(windowMetrics(end, http5xx)),
      })
    const configured = {
      ...env,
      OBSERVABILITY_OTLP_LOGS_ENDPOINT: `${INGEST}/v1/logs`,
      OBSERVABILITY_OTLP_KEY: plaintextKey,
      APPLICATION_ALERTS_CONFIG: CONFIG,
      APPLICATION_ALERTS_SLACK_TOKEN: crypto.randomUUID(),
      APPLICATION_ALERTS_SLACK_CHANNEL: 'C0FIXTURE01',
    }

    // Two handled server errors in the 10:00–10:05 window; availability stays healthy.
    const failing = new Hono<AppEnv>()
    failing.use('*', requestIdMiddleware)
    failing.onError(onError)
    failing.get('/boom', () => {
      throw new TypeError('synthetic failure')
    })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const _ of [1, 2])
      expect((await failing.request('/boom', {}, configured)).status).toBe(500)
    expect((await app.request('/health', {}, configured)).status).toBe(200)
    await vi.waitFor(async () => {
      const row = await d1
        .prepare("SELECT COUNT(*) AS n FROM otel_events WHERE event_name = 'kit.exception'")
        .first<{ n: number }>()
      expect(row?.n).toBe(2)
    })
    expect((await exportMetrics(T0 + WINDOW_MS)).status).toBe(200)

    await scheduledApplicationAlerts({ scheduledTime: T0 + WINDOW_MS + 2 * 60_000 }, d1, configured)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('*Incidents applicatifs — Exemple API test local*')
    expect(texts[0]).toContain('🔴 Ouvert : `TypeError` (empreinte `')
    expect(texts[0]).toContain('2 sur 200 invocations')
    expect(texts[0]).not.toContain('synthetic failure')

    // A duplicate tick sends nothing; healthy windows for 30 minutes confirm the recovery.
    await scheduledApplicationAlerts({ scheduledTime: T0 + WINDOW_MS + 2 * 60_000 }, d1, configured)
    for (let index = 2; index <= 7; index++) {
      const end = T0 + index * WINDOW_MS
      expect((await exportMetrics(end)).status).toBe(200)
      await scheduledApplicationAlerts({ scheduledTime: end + 2 * 60_000 }, d1, configured)
    }
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('✅ Rétabli : `TypeError`')
  })

  it('does nothing without configuration', async () => {
    const { env } = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await scheduledApplicationAlerts({ scheduledTime: T0 }, env.DB as unknown as KitD1Database, {})
    expect(fetch).not.toHaveBeenCalled()
  })
})
