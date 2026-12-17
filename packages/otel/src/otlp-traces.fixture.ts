// Binary fixture encoded from the same synthetic spans with upstream opentelemetry-proto
// (Python `opentelemetry-proto` 1.39.0). OTLP/JSON spells ids in hex, protobuf in raw bytes.

const str = (key: string, value: string) => ({ key, value: { stringValue: value } })
export const TRACE_ID = '5b8efff798038103d269b633813fc60c'
export const ROOT_SPAN_ID = 'eee19b7ec3c1b174'
export const CHILD_SPAN_ID = 'eee19b7ec3c1b175'

export const tracesJson = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          str('service.name', 'checkout'),
          str('service.version', '1.2.3'),
          str('deployment.environment.name', 'staging'),
          str('host.name', 'private-host'),
        ],
      },
      scopeSpans: [
        {
          scope: { name: 'synthetic' },
          spans: [
            {
              traceId: TRACE_ID,
              spanId: ROOT_SPAN_ID,
              name: 'GET /users/42?token=PLACEHOLDER',
              kind: 2,
              startTimeUnixNano: '1765454400123456789',
              endTimeUnixNano: '1765454400223456789',
              attributes: [
                str('http.request.method', 'GET'),
                { key: 'http.response.status_code', value: { intValue: '503' } },
                str('url.full', 'https://example.test/users/42?token=PLACEHOLDER'),
                str('user.email', 'agent@example.test'),
              ],
              events: [
                {
                  timeUnixNano: '1765454400200000000',
                  name: 'exception',
                  attributes: [str('exception.message', 'private stack')],
                },
              ],
              links: [{ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331' }],
              status: { code: 2, message: 'private failure detail' },
            },
            {
              traceId: TRACE_ID,
              spanId: CHILD_SPAN_ID,
              parentSpanId: ROOT_SPAN_ID,
              name: 'SELECT secret_table',
              kind: 3,
              startTimeUnixNano: '1765454400130000000',
              endTimeUnixNano: '1765454400130000500',
              attributes: [
                str('db.system.name', 'postgresql'),
                str('db.query.text', 'SELECT * FROM secret_table'),
              ],
            },
            {
              traceId: '00000000000000000000000000000000',
              spanId: 'eee19b7ec3c1b176',
              startTimeUnixNano: '1',
              endTimeUnixNano: '2',
            },
            {
              traceId: TRACE_ID,
              spanId: 'eee19b7ec3c1b177',
              startTimeUnixNano: '1765454400200000000',
              endTimeUnixNano: '1765454400100000000',
            },
          ],
        },
      ],
    },
  ],
}

const tracesBase64 =
  'Cv8FCn8KGgoMc2VydmljZS5uYW1lEgoKCGNoZWNrb3V0ChoKD3NlcnZpY2UudmVyc2lvbhIHCgUxLjIuMwooChtkZXBsb3lt' +
  'ZW50LmVudmlyb25tZW50Lm5hbWUSCQoHc3RhZ2luZwobCglob3N0Lm5hbWUSDgoMcHJpdmF0ZS1ob3N0EvsECgsKCXN5bnRo' +
  'ZXRpYxLqAgoQW47/95gDgQPSabYzgT/GDBII7uGbfsPBsXQqH0dFVCAvdXNlcnMvNDI/dG9rZW49UExBQ0VIT0xERVIwAjkV' +
  'TYJSbCeAGEEVLnhYbCeAGEocChNodHRwLnJlcXVlc3QubWV0aG9kEgUKA0dFVEogChlodHRwLnJlc3BvbnNlLnN0YXR1c19j' +
  'b2RlEgMY9wNKPQoIdXJsLmZ1bGwSMQovaHR0cHM6Ly9leGFtcGxlLnRlc3QvdXNlcnMvNDI/dG9rZW49UExBQ0VIT0xERVJK' +
  'IgoKdXNlci5lbWFpbBIUChJhZ2VudEBleGFtcGxlLnRlc3RaOgkAQhJXbCeAGBIJZXhjZXB0aW9uGiQKEWV4Y2VwdGlvbi5t' +
  'ZXNzYWdlEg8KDXByaXZhdGUgc3RhY2tqHAoQCvdlGRbNQ92ESOshHIAxnBIIt61rcWkgMzF6GhIWcHJpdmF0ZSBmYWlsdXJl' +
  'IGRldGFpbBgCEp4BChBbjv/3mAOBA9JptjOBP8YMEgju4Zt+w8GxdSII7uGbfsPBsXQqE1NFTEVDVCBzZWNyZXRfdGFibGUw' +
  'AzmAJOZSbCeAGEF0JuZSbCeAGEoeCg5kYi5zeXN0ZW0ubmFtZRIMCgpwb3N0Z3Jlc3FsSi0KDWRiLnF1ZXJ5LnRleHQSHAoa' +
  'U0VMRUNUICogRlJPTSBzZWNyZXRfdGFibGUSLgoQAAAAAAAAAAAAAAAAAAAAABII7uGbfsPBsXY5AQAAAAAAAABBAgAAAAAA' +
  'AAASLgoQW47/95gDgQPSabYzgT/GDBII7uGbfsPBsXc5AEISV2wngBhBAGEcUWwngBg='

export function tracesProtobufBytes(): Uint8Array<ArrayBuffer> {
  const binary = atob(tracesBase64)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}
