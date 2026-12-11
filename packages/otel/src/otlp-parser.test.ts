import { describe, expect, it } from 'vitest'
import { parseOtlpLogsRequest, parseOtlpMetricsRequest, parseUnixNanoToMs } from './otlp-parser'

const RECEIVED_AT = Date.UTC(2026, 11, 11, 12, 0, 0)

describe('OTLP/HTTP JSON parser', () => {
  it('converts 64-bit unix nanoseconds to epoch ms safely', () => {
    expect(parseUnixNanoToMs('1765454400123456789', RECEIVED_AT)).toBe(1765454400123)
    expect(parseUnixNanoToMs(1_765_454_400_000_000, RECEIVED_AT)).toBe(1_765_454_400)
    expect(parseUnixNanoToMs('invalid', RECEIVED_AT)).toBe(RECEIVED_AT)
    expect(parseUnixNanoToMs(null, RECEIVED_AT)).toBe(RECEIVED_AT)
    expect(parseUnixNanoToMs('0', RECEIVED_AT)).toBe(RECEIVED_AT)
  })

  it('normalizes agent skill, command, MCP, decision, and api_request log records', () => {
    const payload = {
      resourceLogs: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'claude-code' } },
              { key: 'service.version', value: { stringValue: '2.1.350' } },
              { key: 'user.email', value: { stringValue: 'alice@example.test' } },
            ],
          },
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: '1765454400000000000',
                  severityText: 'INFO',
                  body: { stringValue: 'claude_code.tool_result' },
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'tool_result' } },
                    { key: 'session.id', value: { stringValue: 'sess-1' } },
                    { key: 'prompt.id', value: { stringValue: 'prompt-1' } },
                    { key: 'tool_name', value: { stringValue: 'Skill' } },
                    {
                      key: 'tool_parameters',
                      value: {
                        stringValue: JSON.stringify({
                          skill_name: 'upload-creas',
                          mcp_server_name: 'forge',
                          mcp_tool_name: 'publish',
                        }),
                      },
                    },
                    { key: 'success', value: { stringValue: 'true' } },
                    { key: 'duration_ms', value: { intValue: '420' } },
                    { key: 'prompt', value: { stringValue: 'sensitive prompt' } },
                  ],
                },
                {
                  observedTimeUnixNano: '1765454405000000000',
                  body: { stringValue: 'claude_code.api_request' },
                  attributes: [
                    { key: 'session.id', value: { stringValue: 'sess-1' } },
                    { key: 'model', value: { stringValue: 'claude-sonnet-4-6' } },
                    { key: 'cost_usd', value: { doubleValue: 0.042 } },
                    { key: 'input_tokens', value: { intValue: 1500 } },
                    { key: 'output_tokens', value: { intValue: 350 } },
                    { key: 'cache_read_tokens', value: { intValue: 8000 } },
                    { key: 'cache_creation_tokens', value: { intValue: 200 } },
                    { key: 'success', value: { boolValue: false } },
                    { key: 'error_type', value: { stringValue: 'rate_limit' } },
                    { key: 'error', value: { stringValue: '429 Too Many Requests' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }

    const res = parseOtlpLogsRequest(payload, {
      orgId: 'org-a',
      receivedAt: RECEIVED_AT,
      captureContent: false,
    })

    expect(res.rejectedCount).toBe(0)
    expect(res.events).toHaveLength(2)

    const [first, second] = res.events
    expect(first?.eventName).toBe('tool_result')
    expect(first?.serviceName).toBe('claude-code')
    expect(first?.userEmail).toBe('alice@example.test')
    expect(first?.skillName).toBe('upload-creas')
    expect(first?.mcpServer).toBe('forge')
    expect(first?.mcpTool).toBe('publish')
    expect(first?.success).toBe(1)
    expect(first?.durationMs).toBe(420)
    expect(first?.bodyText).toBeNull()
    expect(JSON.parse(first?.attributesJson ?? '{}')).not.toHaveProperty('prompt')

    expect(second?.eventName).toBe('claude_code.api_request')
    expect(second?.model).toBe('claude-sonnet-4-6')
    expect(second?.costUsd).toBeCloseTo(0.042)
    expect(second?.inputTokens).toBe(1500)
    expect(second?.outputTokens).toBe(350)
    expect(second?.cacheReadTokens).toBe(8000)
    expect(second?.cacheCreationTokens).toBe(200)
    expect(second?.success).toBe(0)
    expect(second?.errorType).toBe('rate_limit')
    expect(second?.errorMessage).toBe('429 Too Many Requests')
  })

  it('enforces maxBatchRecords and tracks rejectedCount on logs and metrics', () => {
    const logs = parseOtlpLogsRequest(
      {
        resourceLogs: [
          {
            scopeLogs: [
              {
                logRecords: [
                  { body: { stringValue: 'a' } },
                  { body: { stringValue: 'b' } },
                  { body: { stringValue: 'c' } },
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: RECEIVED_AT, captureContent: true, maxBatchRecords: 2 },
    )
    expect(logs.events).toHaveLength(2)
    expect(logs.rejectedCount).toBe(1)

    const metrics = parseOtlpMetricsRequest(
      {
        resourceMetrics: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }],
            },
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'claude_code.cost.usage',
                    unit: 'USD',
                    sum: {
                      dataPoints: [
                        {
                          timeUnixNano: '1765454400000000000',
                          asDouble: 0.15,
                          attributes: [{ key: 'model', value: { stringValue: 'sonnet' } }],
                        },
                        { timeUnixNano: '1765454401000000000' }, // missing numeric value -> rejected
                      ],
                    },
                  },
                  {
                    name: 'claude_code.active.sessions',
                    gauge: { dataPoints: [{ asInt: '3' }] },
                  },
                  {
                    name: 'claude_code.turn.latency',
                    unit: 'ms',
                    histogram: { dataPoints: [{ sum: 1200, count: '4' }] },
                  },
                ],
              },
            ],
          },
        ],
      },
      { orgId: 'org-a', receivedAt: RECEIVED_AT, captureContent: false, maxBatchRecords: 2 },
    )

    expect(metrics.metrics).toHaveLength(2)
    expect(metrics.rejectedCount).toBe(2) // 1 invalid datapoint + 1 over maxBatchRecords
    expect(metrics.metrics[0]?.metricType).toBe('sum')
    expect(metrics.metrics[0]?.value).toBeCloseTo(0.15)
    expect(metrics.metrics[0]?.model).toBe('sonnet')
    expect(metrics.metrics[1]?.metricType).toBe('gauge')
    expect(metrics.metrics[1]?.value).toBe(3)
  })
})
