import { describe, expect, it } from 'vitest'
import { metricsRequest, str } from './otel.fixture'
import { parseOtlpMetricsRequest } from './otlp-metrics'
import { parseProtobufMetricsRequest } from './otlp-protobuf'
import { concat, field, fixed, metricsJson, otlpProtobufBytes } from './otlp-protobuf.fixture'

const RECEIVED_AT = Date.UTC(2026, 11, 11, 12, 0, 0)
const options = { orgId: 'org-a', receivedAt: RECEIVED_AT, captureContent: false }

describe('OTLP/HTTP JSON metrics parser', () => {
  it('drops payload and workstation point labels unless content capture is on, over both encodings', () => {
    const captured = {
      'workspace.host_paths': '/private',
      'process.owner': 'local-login',
      arguments: 'private input',
      output: 'private result',
    }
    const labels = [
      ...Object.entries(captured),
      ['token_type', 'output'] as const,
      ['x-api-key', 'PLACEHOLDER'] as const,
    ]
    const attributes = labels.map(([key, value]) => str(key, value))
    const json = metricsRequest([
      { name: 'tokens', sum: { dataPoints: [{ asInt: '17', attributes }] } },
    ])
    const utf8 = new TextEncoder()
    const point = concat(
      fixed(6, (view) => view.setBigInt64(0, 17n, true)),
      ...labels.map(([key, value]) =>
        field(7, concat(field(1, utf8.encode(key)), field(2, field(1, utf8.encode(value))))),
      ),
    )
    const metric = concat(field(1, utf8.encode('tokens')), field(7, field(1, point)))
    const wire = field(1, field(2, field(2, metric)))
    for (const captureContent of [false, true]) {
      const expected = { token_type: 'output', ...(captureContent && captured) }
      for (const { metrics, rejectedCount } of [
        parseOtlpMetricsRequest(json, { ...options, captureContent }),
        parseProtobufMetricsRequest(wire, { ...options, captureContent }),
      ]) {
        expect(rejectedCount).toBe(0)
        expect(metrics).toMatchObject([{ orgId: 'org-a', metricName: 'tokens', value: 17 }])
        expect(JSON.parse(metrics[0]!.attributesJson)).toEqual(expected)
      }
    }
  })

  it('stores sums with temporality and monotonicity, and gauges with exact integers', () => {
    const { metrics, rejectedCount } = parseOtlpMetricsRequest(
      metricsRequest([
        {
          name: 'claude_code.cost.usage',
          unit: 'USD',
          sum: {
            aggregationTemporality: 1,
            isMonotonic: true,
            dataPoints: [
              {
                startTimeUnixNano: '1765454340000000000',
                timeUnixNano: '1765454400000000000',
                asDouble: 0.15,
                attributes: [str('model', 'sonnet')],
              },
            ],
          },
        },
        {
          name: 'claude_code.token.usage',
          sum: {
            aggregationTemporality: 'AGGREGATION_TEMPORALITY_CUMULATIVE',
            dataPoints: [{ asInt: '1200' }],
          },
        },
        { name: 'active.sessions', gauge: { dataPoints: [{ asInt: 3 }] } },
      ]),
      options,
    )

    expect(rejectedCount).toBe(0)
    expect(metrics).toMatchObject([
      {
        metricType: 'sum',
        temporality: 'delta',
        isMonotonic: 1,
        startAt: 1765454340000,
        recordedAt: 1765454400000,
        value: 0.15,
        pointCount: null,
        model: 'sonnet',
      },
      { metricType: 'sum', temporality: 'cumulative', isMonotonic: 0, value: 1200 },
      {
        metricType: 'gauge',
        temporality: null,
        isMonotonic: null,
        value: 3,
        recordedAt: RECEIVED_AT,
        startAt: null,
      },
    ])
  })

  it('keeps sum and observation count apart for histograms and summaries', () => {
    const { metrics, rejectedCount } = parseOtlpMetricsRequest(
      metricsRequest([
        {
          name: 'turn.latency',
          unit: 'ms',
          histogram: {
            aggregationTemporality: 2,
            dataPoints: [{ sum: 1200, count: '4' }, { count: '5' }, {}],
          },
        },
        {
          name: 'latency.exp',
          exponentialHistogram: { aggregationTemporality: 1, dataPoints: [{ sum: 9, count: 3 }] },
        },
        { name: 'latency.summary', summary: { dataPoints: [{ count: '2' }] } },
      ]),
      options,
    )

    expect(rejectedCount).toBe(0)
    expect(metrics.map((m) => [m.metricType, m.value, m.pointCount, m.temporality])).toEqual([
      ['histogram', 1200, 4, 'cumulative'],
      ['histogram', null, 5, 'cumulative'],
      ['histogram', null, 0, 'cumulative'],
      ['exponential_histogram', 9, 3, 'delta'],
      ['summary', 0, 2, null],
    ])
  })

  it('keeps the same delta, signed gauge, histogram and summary values in protobuf', () => {
    const binary = parseProtobufMetricsRequest(otlpProtobufBytes('metrics'), options)
    const json = parseOtlpMetricsRequest(metricsJson, options)
    expect(binary.rejectedCount).toBe(0)
    expect(binary.metrics).toEqual(
      json.metrics.map((point) => ({ ...point, id: expect.any(String) })),
    )
    expect(binary.metrics).toMatchObject([
      { metricType: 'sum', temporality: 'delta', isMonotonic: 1, value: 0.15 },
      { metricType: 'gauge', value: -3 },
      { metricType: 'histogram', value: 12, pointCount: 4 },
      { metricType: 'exponential_histogram', value: 9, pointCount: 3 },
      { metricType: 'summary', value: 5, pointCount: 2 },
    ])
  })

  it('reports invalid points, unsupported metric data and points over the batch cap', () => {
    const { metrics, rejectedCount } = parseOtlpMetricsRequest(
      metricsRequest([
        {
          name: 'm.sum',
          sum: {
            dataPoints: [
              { asInt: '9007199254740993' },
              { asInt: '' },
              {},
              { asDouble: 1 },
              { asDouble: 2 },
              { asDouble: 3 },
            ],
          },
        },
        { name: 'm.hist', histogram: { dataPoints: [{ count: '-1' }] } },
        { name: 'm.future', somethingNew: { dataPoints: [{ asDouble: 1 }] } },
      ]),
      { ...options, maxBatchRecords: 2 },
    )

    expect(metrics.map((m) => m.value)).toEqual([1, 2])
    expect(rejectedCount).toBe(6)
    expect(parseOtlpMetricsRequest({}, options)).toEqual({
      metrics: [],
      rejectedCount: 0,
      losses: [],
    })
  })
})
