import { encodeListCursor } from '@kit/core'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createOtelIngestApp } from './hono'
import { parseOtlpLogsRequest, parseOtlpMetricsRequest } from './otlp-parser'
import {
  createOtelIngestKey,
  getOtelSummary,
  insertOtelEvents,
  insertOtelMetrics,
  listOtelEvents,
  listOtelIngestKeys,
  listOtelMetrics,
  purgeExpiredTelemetry,
  upsertOtelOrgSettings,
} from './repos'
import { sanitizeAttributes } from './sanitize'

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0)

describe('@kit/otel edge cases & error contracts', () => {
  it('handles empty inserts, full filter combinations, validation errors, and malformed cursors', async () => {
    const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)

    expect(await insertOtelEvents(d1, [])).toBe(0)
    expect(await insertOtelMetrics(d1, [])).toBe(0)

    await expect(createOtelIngestKey(d1, { orgId: '  ', name: 'k' })).rejects.toThrow(
      /organization/i,
    )
    await expect(createOtelIngestKey(d1, { orgId: 'org-a', name: '   ' })).rejects.toThrow(/name/i)
    await expect(listOtelIngestKeys(d1, '')).rejects.toThrow(/organization/i)
    await expect(listOtelEvents(d1, { orgId: '' })).rejects.toThrow(/organization/i)
    await expect(listOtelMetrics(d1, { orgId: '' })).rejects.toThrow(/organization/i)
    await expect(getOtelSummary(d1, { orgId: '', fromMs: T0, toMs: T0 + 1000 })).rejects.toThrow(
      /organization/i,
    )
    await expect(
      getOtelSummary(d1, { orgId: 'org-a', fromMs: T0 + 1000, toMs: T0 }),
    ).rejects.toThrow(/range/i)

    const parsed = parseOtlpLogsRequest(
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: String(BigInt(T0) * 1_000_000n),
                    body: { stringValue: 'explicit body text' },
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'user_prompt' } },
                      { key: 'user.email', value: { stringValue: 'ops@test' } },
                      { key: 'session.id', value: { stringValue: 'sess-x' } },
                      { key: 'command_name', value: { stringValue: '/deploy' } },
                      { key: 'tool_name', value: { stringValue: 'Bash' } },
                      {
                        key: 'tool_parameters',
                        value: {
                          kvlistValue: { values: [{ key: 'skill', value: { stringValue: 's1' } }] },
                        },
                      },
                      { key: 'success', value: { stringValue: '0' } },
                    ],
                  },
                  {
                    timeUnixNano: String(BigInt(T0 + 5000) * 1_000_000n),
                    attributes: [
                      { key: 'tool_parameters', value: { stringValue: '{bad json' } },
                      { key: 'success', value: { stringValue: '1' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: T0, captureContent: true },
    )
    expect(parsed.events[0]?.bodyText).toBe('explicit body text')
    expect(parsed.events[0]?.skillName).toBe('s1')
    expect(parsed.events[0]?.success).toBe(0)
    expect(parsed.events[1]?.success).toBe(1)
    await insertOtelEvents(d1, parsed.events)

    const filtered = await listOtelEvents(d1, {
      orgId: 'org-a',
      fromMs: T0 - 1,
      toMs: T0 + 1,
      eventName: 'user_prompt',
      commandName: '/deploy',
      toolName: 'Bash',
      userEmail: 'ops@test',
      sessionId: 'sess-x',
      success: false,
    })
    expect(filtered.items).toHaveLength(1)

    const okFiltered = await listOtelEvents(d1, { orgId: 'org-a', success: true })
    expect(okFiltered.items).toHaveLength(1)

    const wrongShapeCursor = encodeListCursor({ ts: 'bad', id: 123 })
    await expect(listOtelEvents(d1, { orgId: 'org-a', cursor: wrongShapeCursor })).rejects.toThrow(
      /Invalid cursor/,
    )

    const mParsed = parseOtlpMetricsRequest(
      {
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'hist.count.only',
                    histogram: {
                      dataPoints: [{ count: '5', timeUnixNano: String(BigInt(T0) * 1_000_000n) }],
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: T0, captureContent: false },
    )
    await insertOtelMetrics(d1, mParsed.metrics)
    const mFiltered = await listOtelMetrics(d1, {
      orgId: 'org-a',
      metricName: 'hist.count.only',
      fromMs: T0 - 1,
      toMs: T0 + 1,
    })
    expect(mFiltered.items).toHaveLength(1)
    expect(mFiltered.items[0]?.value).toBe(5)

    // Summary over window & retention purge using org setting
    const summary = await getOtelSummary(d1, {
      orgId: 'org-a',
      fromMs: T0 - 1000,
      toMs: T0 + 10_000,
    })
    expect(summary.totals.events).toBe(2)

    await upsertOtelOrgSettings(d1, { orgId: 'org-a', retentionDays: 1, nowMs: T0 })
    const purged = await purgeExpiredTelemetry(d1, {
      orgId: 'org-a',
      nowMs: T0 + 2 * 86_400_000,
    })
    expect(purged).toEqual({ deletedEvents: 2, deletedMetrics: 1 })
  })

  it('returns proper OTLP error codes for empty bodies, invalid UTF-8, metrics overflow, and DB errors', async () => {
    const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)
    const { plaintextKey } = await createOtelIngestKey(d1, {
      orgId: 'org-a',
      name: 'k1',
      nowMs: T0,
    })
    const headers = {
      authorization: `Bearer ${plaintextKey}`,
      'content-type': 'application/json',
    }

    const app = createOtelIngestApp({ getDb: () => d1, maxBatchRecords: 1, now: () => T0 })

    // Empty body -> 400
    const emptyRes = await app.request('/v1/logs', { method: 'POST', headers, body: '' })
    expect(emptyRes.status).toBe(400)

    // Invalid UTF-8 bytes -> 400
    const badUtf8 = await app.request('/v1/logs', {
      method: 'POST',
      headers,
      body: new Uint8Array([0xff, 0xfe]),
    })
    expect(badUtf8.status).toBe(400)

    // Empty resourceLogs / resourceMetrics -> 200 {}
    expect(
      (
        await app.request('/v1/logs', {
          method: 'POST',
          headers,
          body: JSON.stringify({ resourceLogs: [] }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await app.request('/v1/metrics', {
          method: 'POST',
          headers,
          body: JSON.stringify({ resourceMetrics: [] }),
        })
      ).status,
    ).toBe(200)

    // Metrics partialSuccess on overflow
    const overflowMetrics = await app.request('/v1/metrics', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'm1',
                    sum: { dataPoints: [{ asInt: 1 }, { asInt: 2 }] },
                  },
                ],
              },
            ],
          },
        ],
      }),
    })
    expect(overflowMetrics.status).toBe(200)
    expect(await overflowMetrics.json()).toEqual({
      partialSuccess: {
        rejectedDataPoints: 1,
        errorMessage: 'Some metric data points were rejected',
      },
    })

    // Sanitize array truncation & non-plain object values
    const sanitized = sanitizeAttributes(
      { arr: [1, 'a', true, null, { prompt: 'drop', ok: 'keep' }], deep: [[[[[[['too deep']]]]]]] },
      { captureContent: false },
    )
    expect((sanitized.arr as unknown[])[4]).toEqual({ ok: 'keep' })

    // Broken DB triggers 500 gRPC INTERNAL on /v1/logs and /v1/metrics
    const failingApp = createOtelIngestApp({
      getDb: () =>
        ({
          prepare: () => {
            throw new Error('D1 unavailable')
          },
          batch: async () => {
            throw new Error('D1 unavailable')
          },
        }) as never,
    })
    const failLog = await failingApp.request('/v1/logs', {
      method: 'POST',
      headers,
      body: JSON.stringify({ resourceLogs: [] }),
    })
    expect(failLog.status).toBe(500)
  })
})
