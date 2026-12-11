import { describe, expect, it } from 'vitest'
import { createOtelTestDb, logsRequest, metricsRequest, nanos, ORG_A, str } from './otel.fixture'
import { parseOtlpMetricsRequest } from './otlp-metrics'
import { parseOtlpLogsRequest } from './otlp-parser'
import {
  createOtelIngestKey,
  getOtelSummary,
  insertOtelEvents,
  insertOtelMetrics,
  listOtelEvents,
  listOtelIngestKeys,
  listOtelMetrics,
  purgeExpiredTelemetry,
} from './repos'

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0)

describe('@kit/otel filters and validation contracts', () => {
  it('rejects blank Organization ids, blank key names and inverted summary windows', async () => {
    const d1 = await createOtelTestDb()
    await expect(createOtelIngestKey(d1, { orgId: '  ', name: 'k' })).rejects.toThrow(
      /organization/i,
    )
    await expect(createOtelIngestKey(d1, { orgId: ORG_A, name: '   ' })).rejects.toThrow(/name/i)
    await expect(listOtelIngestKeys(d1, '')).rejects.toThrow(/organization/i)
    await expect(listOtelEvents(d1, { orgId: '' })).rejects.toThrow(/organization/i)
    await expect(listOtelMetrics(d1, { orgId: '\0' })).rejects.toThrow(/organization/i)
    await expect(purgeExpiredTelemetry(d1, { orgId: ' ' })).rejects.toThrow(/organization/i)
    await expect(getOtelSummary(d1, { orgId: '', fromMs: T0, toMs: T0 })).rejects.toThrow(
      /organization/i,
    )
    await expect(getOtelSummary(d1, { orgId: ORG_A, fromMs: T0 + 1, toMs: T0 })).rejects.toThrow(
      /range/i,
    )
  })

  it('combines every event and metric filter within one Organization', async () => {
    const d1 = await createOtelTestDb()
    const created = await createOtelIngestKey(d1, { orgId: ORG_A, name: 'k', nowMs: T0 })
    const auth = { keyId: created.key.id, orgId: ORG_A }
    const { events } = parseOtlpLogsRequest(
      logsRequest([
        {
          timeUnixNano: nanos(T0),
          attributes: [
            str('event.name', 'user_prompt'),
            str('user.email', 'ops@test'),
            str('session.id', 'sess-x'),
            str('command_name', '/deploy'),
            str('tool_name', 'Bash'),
            {
              key: 'tool_parameters',
              value: { kvlistValue: { values: [str('skill', 's1')] } },
            },
            str('success', '0'),
          ],
        },
        { timeUnixNano: nanos(T0 + 5000), attributes: [str('success', '1')] },
      ]),
      { orgId: ORG_A, receivedAt: T0, captureContent: false },
    )
    await insertOtelEvents(d1, auth, events)

    const filtered = await listOtelEvents(d1, {
      orgId: ORG_A,
      fromMs: T0 - 1,
      toMs: T0 + 1,
      eventName: 'user_prompt',
      skillName: 's1',
      commandName: '/deploy',
      toolName: 'Bash',
      userEmail: 'ops@test',
      sessionId: 'sess-x',
      success: false,
    })
    expect(filtered.items).toHaveLength(1)
    expect((await listOtelEvents(d1, { orgId: ORG_A, success: true })).items).toHaveLength(1)

    const { metrics } = parseOtlpMetricsRequest(
      metricsRequest([
        {
          name: 'latency',
          histogram: {
            dataPoints: [
              {
                count: '5',
                timeUnixNano: nanos(T0),
                attributes: [str('user.email', 'ops@test'), str('model', 'opus')],
              },
            ],
          },
        },
        { name: 'other', gauge: { dataPoints: [{ asDouble: 1, timeUnixNano: nanos(T0) }] } },
      ]),
      { orgId: ORG_A, receivedAt: T0, captureContent: false },
    )
    await insertOtelMetrics(d1, auth, metrics)
    const metricPage = await listOtelMetrics(d1, {
      orgId: ORG_A,
      metricName: 'latency',
      userEmail: 'ops@test',
      model: 'opus',
      fromMs: T0 - 1,
      toMs: T0 + 1,
    })
    expect(metricPage.items).toMatchObject([
      { metricType: 'histogram', value: null, pointCount: 5, isMonotonic: null },
    ])
  })
})
