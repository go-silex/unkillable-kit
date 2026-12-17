import type { KitD1Database } from '@kit/db'
import { createOtelIngestApp } from '@kit/otel/hono'
import { createOtelIngestKey, listOtelEvents } from '@kit/otel/repos'
import { describe, expect, it } from 'vitest'
import { createDb, FP, ORG_A, ORG_B, T0 } from './application.fixture'
import { WINDOW_MS } from './config'
import { readTargetTelemetry } from './telemetry'

/** Fictitious scopes, release and trace ids only. */
const SERVICE = 'atelier-api'
const ENV = 'staging'
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736'
const SPAN = '00f067aa0ba902b7'
const RANGE = { metricsFrom: T0, exceptionsFrom: T0, to: T0 + WINDOW_MS }

const str = (key: string, value: string) => ({ key, value: { stringValue: value } })
const target = (orgId: string, environment = ENV) => ({
  orgId,
  service: SERVICE,
  environment,
  application: 'Atelier Démo',
  environmentLabel: environment,
  exceptions: 'complete' as const,
})

/**
 * One traced `kit.exception` shaped like the `@kit/observability` reporter's, with the
 * environment on the record (the reporter) or on the resource only (OTel convention, next to
 * other small resource attributes that compete for the resource budget).
 */
function tracedException(environmentOn: 'record' | 'resource') {
  const environment = [str('deployment.environment.name', ENV)]
  const resource = [str('service.name', SERVICE), str('service.version', '1.4.2')]
  if (environmentOn === 'resource') {
    resource.push(
      ...environment,
      str('host.arch', 'amd64'),
      str('os.type', 'linux'),
      str('telemetry.sdk.language', 'webjs'),
      str('cloud.provider', 'cloudflare'),
    )
  }
  return {
    resourceLogs: [
      {
        resource: { attributes: resource },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: String(BigInt(T0 + 60_000) * 1_000_000n),
                severityText: 'ERROR',
                eventName: 'kit.exception',
                traceId: TRACE,
                spanId: SPAN,
                attributes: [
                  ...(environmentOn === 'record' ? environment : []),
                  str('error.type', 'TypeError'),
                  str('kit.runtime', 'server'),
                  str('kit.fingerprint', FP[0]!),
                  { key: 'success', value: { boolValue: false } },
                  str('kit.location', 'notes.create'),
                ],
              },
            ],
          },
        ],
      },
    ],
  }
}

/** Ingests one record for `ORG_A` through the OTLP receiver at a given attribute cap. */
async function ingest(
  maxAttributesBytes: number | undefined,
  environmentOn: 'record' | 'resource' = 'record',
) {
  const db = createDb()
  const d1 = db as unknown as KitD1Database
  for (const id of [ORG_A, ORG_B]) {
    await db
      .prepare(
        'INSERT INTO organization (id, name, slug, created_at, status) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(id, id, id, 0, 'active')
      .run()
  }
  const { plaintextKey } = await createOtelIngestKey(d1, {
    orgId: ORG_A,
    name: 'alerts',
    nowMs: T0,
  })
  const app = createOtelIngestApp({ getDb: () => d1, maxAttributesBytes, now: () => T0 })
  const res = await app.request('/v1/logs', {
    method: 'POST',
    headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(tracedException(environmentOn)),
  })
  expect(res.status).toBe(200)
  const row = await db
    .prepare('SELECT attributes_json AS json FROM otel_events')
    .first<{ json: string }>()
  return { db, d1, stored: row!.json }
}

describe('traced kit.exception records under a small attribute cap', () => {
  it.each([
    [120, false],
    [160, false],
    [200, true],
    [undefined, true],
  ])('are selected and counted by the alert query at a %s-byte cap', async (cap, traced) => {
    const { db, d1, stored } = await ingest(cap)
    if (cap) expect(new TextEncoder().encode(stored).byteLength).toBeLessThanOrEqual(cap)
    const { occurrences, rejectedAt } = await readTargetTelemetry(db, target(ORG_A), RANGE, 10)
    expect(rejectedAt).toEqual([])
    expect(occurrences).toEqual([
      expect.objectContaining({ fingerprint: FP[0], runtime: 'server', environment: ENV }),
    ])
    const linked = await listOtelEvents(d1, { orgId: ORG_A, traceId: TRACE })
    expect(linked.items).toHaveLength(traced ? 1 : 0)
  })

  it('keeps a resource-only environment through the resource budget', async () => {
    const { db, stored } = await ingest(160, 'resource')
    expect(JSON.parse(stored)).toMatchObject({ 'deployment.environment.name': ENV })
    const { occurrences } = await readTargetTelemetry(db, target(ORG_A), RANGE, 10)
    expect(occurrences).toHaveLength(1)
  })

  it('stays out of other Organizations and environments', async () => {
    const { db } = await ingest(160)
    expect((await readTargetTelemetry(db, target(ORG_A), RANGE, 10)).occurrences).toHaveLength(1)
    expect((await readTargetTelemetry(db, target(ORG_B), RANGE, 10)).occurrences).toEqual([])
    expect(
      (await readTargetTelemetry(db, target(ORG_A, 'production'), RANGE, 10)).occurrences,
    ).toEqual([])
  })
})
