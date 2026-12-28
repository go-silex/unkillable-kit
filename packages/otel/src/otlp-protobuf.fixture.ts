// Binary fixtures encoded from the JSON below with the upstream OTLP v1.12 protobuf schemas.

const str = (key: string, value: string) => ({ key, value: { stringValue: value } })
const timeUnixNano = '1765454400123456789'
const startTimeUnixNano = '1765454340000000000'
const resource = {
  attributes: [str('service.name', 'codex'), str('user.email', 'agent@example.test')],
}
const attributes = [
  str('model', 'test-model'),
  {
    key: 'context',
    value: {
      kvlistValue: {
        values: [
          str('region', 'local'),
          {
            key: 'labels',
            value: {
              arrayValue: {
                values: [
                  { stringValue: 'sample' },
                  { boolValue: true },
                  { intValue: '-7' },
                  { bytesValue: 'AQID' },
                  { doubleValue: 1.25 },
                ],
              },
            },
          },
          str('api_key', 'PLACEHOLDER'),
        ],
      },
    },
  },
]
const exemplar = {
  timeUnixNano,
  asDouble: 1.5,
  filteredAttributes: [str('sample', 'yes')],
  traceId: 'AAECAwQFBgcICQoLDA0ODw==',
  spanId: 'AAECAwQFBgc=',
}
const inputs = {
  logs: {
    resourceLogs: [
      {
        resource,
        scopeLogs: [
          {
            scope: { name: 'codex' },
            logRecords: [
              {
                eventName: 'event otel/src/events/session_telemetry.rs:368',
                timeUnixNano,
                observedTimeUnixNano: '1765454401000000000',
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: 'private prompt body' },
                attributes: [
                  str('event.name', 'codex.tool_result'),
                  str('session.id', 'session-1'),
                  str('prompt', 'private prompt'),
                  str('tool_name', 'shell'),
                  str('error', 'password=PLACEHOLDER'),
                  str('tool_parameters', '{"command":"echo synthetic","api_key":"PLACEHOLDER"}'),
                  ...attributes,
                ],
                // OTLP/JSON encodes trace context as hex; the binary fixture carries the same bytes.
                traceId: '000102030405060708090a0b0c0d0e0f',
                spanId: '0001020304050607',
              },
            ],
          },
        ],
      },
    ],
  },
  metrics: {
    resourceMetrics: [
      {
        resource,
        scopeMetrics: [
          {
            scope: { name: 'codex' },
            metrics: [
              {
                name: 'cost.usage',
                unit: 'USD',
                sum: {
                  aggregationTemporality: 1,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      startTimeUnixNano,
                      timeUnixNano,
                      asDouble: 0.15,
                      attributes,
                      exemplars: [exemplar],
                    },
                  ],
                },
              },
              {
                name: 'sessions.active',
                unit: '1',
                gauge: { dataPoints: [{ timeUnixNano, asInt: '-3' }] },
              },
              {
                name: 'turn.latency',
                unit: 'ms',
                histogram: {
                  aggregationTemporality: 2,
                  dataPoints: [
                    {
                      startTimeUnixNano,
                      timeUnixNano,
                      count: '4',
                      sum: 12,
                      bucketCounts: ['1', '2', '1'],
                      explicitBounds: [1, 5],
                      min: 0.5,
                      max: 7,
                      exemplars: [exemplar],
                    },
                  ],
                },
              },
              {
                name: 'turn.latency.exp',
                exponentialHistogram: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      startTimeUnixNano,
                      timeUnixNano,
                      count: '3',
                      sum: 9,
                      scale: -1,
                      zeroCount: '1',
                      positive: { offset: -1, bucketCounts: ['2'] },
                      negative: { offset: 0, bucketCounts: [] },
                    },
                  ],
                },
              },
              {
                name: 'turn.latency.summary',
                summary: {
                  dataPoints: [
                    {
                      startTimeUnixNano,
                      timeUnixNano,
                      count: '2',
                      sum: 5,
                      quantileValues: [{ quantile: 0.5, value: 2.5 }],
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  },
}

export const logsJson = inputs.logs
export const metricsJson = inputs.metrics

const logsBase64 =
  'CrUECj0KFwoMc2VydmljZS5uYW1lEgcKBWNvZGV4CiIKCnVzZXIuZW1haWwSFAoSYWdlbnRAZXhhbXBsZS50ZXN0EvMDCgcK' +
  'BWNvZGV4EucDCRVNglJsJ4AYEAkaBElORk8qFQoTcHJpdmF0ZSBwcm9tcHQgYm9keTIhCgpldmVudC5uYW1lEhMKEWNvZGV4' +
  'LnRvb2xfcmVzdWx0MhkKCnNlc3Npb24uaWQSCwoJc2Vzc2lvbi0xMhoKBnByb21wdBIQCg5wcml2YXRlIHByb21wdDIUCgl0' +
  'b29sX25hbWUSBwoFc2hlbGwyHwoFZXJyb3ISFgoUcGFzc3dvcmQ9UExBQ0VIT0xERVIySQoPdG9vbF9wYXJhbWV0ZXJzEjYK' +
  'NHsiY29tbWFuZCI6ImVjaG8gc3ludGhldGljIiwiYXBpX2tleSI6IlBMQUNFSE9MREVSIn0yFQoFbW9kZWwSDAoKdGVzdC1t' +
  'b2RlbDJ1Cgdjb250ZXh0EmoyaAoRCgZyZWdpb24SBwoFbG9jYWwKOQoGbGFiZWxzEi8qLQoICgZzYW1wbGUKAhABCgsY+f//' +
  '////////AQoFOgMBAgMKCSEAAAAAAAD0PwoYCgdhcGlfa2V5Eg0KC1BMQUNFSE9MREVSShAAAQIDBAUGBwgJCgsMDQ4PUggA' +
  'AQIDBAUGB1kASsGGbCeAGGIuZXZlbnQgb3RlbC9zcmMvZXZlbnRzL3Nlc3Npb25fdGVsZW1ldHJ5LnJzOjM2OA=='

const metricsBase64 =
  'CuUFCj0KFwoMc2VydmljZS5uYW1lEgcKBWNvZGV4CiIKCnVzZXIuZW1haWwSFAoSYWdlbnRAZXhhbXBsZS50ZXN0EqMFCgcK' +
  'BWNvZGV4EoUCCgpjb3N0LnVzYWdlGgNVU0Q68QEK6gERACjfUl4ngBgZFU2CUmwngBghMzMzMzMzwz8qPxEVTYJSbCeAGBkA' +
  'AAAAAAD4PyIIAAECAwQFBgcqEAABAgMEBQYHCAkKCwwNDg86DwoGc2FtcGxlEgUKA3llczoVCgVtb2RlbBIMCgp0ZXN0LW1v' +
  'ZGVsOnUKB2NvbnRleHQSajJoChEKBnJlZ2lvbhIHCgVsb2NhbAo5CgZsYWJlbHMSLyotCggKBnNhbXBsZQoCEAEKCxj5////' +
  '//////8BCgU6AwECAwoJIQAAAAAAAPQ/ChgKB2FwaV9rZXkSDQoLUExBQ0VIT0xERVIQARgBEioKD3Nlc3Npb25zLmFjdGl2' +
  'ZRoBMSoUChIZFU2CUmwngBgx/f////////8SvQEKDHR1cm4ubGF0ZW5jeRoCbXNKqAEKowERACjfUl4ngBgZFU2CUmwngBgh' +
  'BAAAAAAAAAApAAAAAAAAKEAyGAEAAAAAAAAAAgAAAAAAAAABAAAAAAAAADoQAAAAAAAA8D8AAAAAAAAUQEI/ERVNglJsJ4AY' +
  'GQAAAAAAAPg/IggAAQIDBAUGByoQAAECAwQFBgcICQoLDA0ODzoPCgZzYW1wbGUSBQoDeWVzWQAAAAAAAOA/YQAAAAAAABxA' +
  'EAISUAoQdHVybi5sYXRlbmN5LmV4cFI8CjgRACjfUl4ngBgZFU2CUmwngBghAwAAAAAAAAApAAAAAAAAIkAwATkBAAAAAAAA' +
  'AEIFCAESAQJKABABElIKFHR1cm4ubGF0ZW5jeS5zdW1tYXJ5WjoKOBEAKN9SXieAGBkVTYJSbCeAGCECAAAAAAAAACkAAAAA' +
  'AAAUQDISCQAAAAAAAOA/EQAAAAAAAARA'

export function otlpProtobufBytes(kind: 'logs' | 'metrics'): Uint8Array<ArrayBuffer> {
  const binary = atob(kind === 'logs' ? logsBase64 : metricsBase64)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** Minimal OTLP wire writer for synthetic inputs, independent of the production codec. */
export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

export function varint(value: number): Uint8Array {
  const bytes: number[] = []
  let rest = value
  do {
    bytes.push((rest % 128) | (rest >= 128 ? 128 : 0))
    rest = Math.floor(rest / 128)
  } while (rest)
  return Uint8Array.from(bytes)
}

/** A length-delimited field (wire type 2). */
export function field(number: number, bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(varint(number * 8 + 2), varint(bytes.length), bytes)
}

/** A fixed64 field (wire type 1). */
export function fixed(number: number, write: (view: DataView) => void): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(8)
  write(new DataView(bytes.buffer))
  return concat(varint(number * 8 + 1), bytes)
}
