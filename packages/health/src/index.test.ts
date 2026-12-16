import { expect, test } from 'vitest'
import {
  evaluateReadiness,
  privateHealthResponse,
  type ReadinessInput,
  readinessResponse,
} from './index'

const now = 1_000_000
const good = { version: 'v1', measuredAt: now - 99, ok: true }
const input = (measurement: unknown = good, maxAgeMs = 100): ReadinessInput => ({
  version: 'v1',
  now,
  checks: [{ measurement, maxAgeMs }],
})

async function verdict(data: ReadinessInput, expected: boolean) {
  const result = evaluateReadiness(data)
  const response = readinessResponse(result)
  expect(response.status).toBe(expected ? 200 : 503)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toStrictEqual({ ok: expected })
  return result.failures
}

test('all required observations must be fresh for the serving version', async () => {
  const checks = [
    { measurement: good, maxAgeMs: 100 },
    { measurement: { ...good, measuredAt: now }, maxAgeMs: 1 },
  ]
  expect(await verdict({ ...input(), checks }, true)).toEqual([])
  checks[1].measurement.measuredAt--
  expect(await verdict({ ...input(), checks }, false)).toEqual([{ check: 1, reason: 'stale' }])
})

test.each([
  [null, 'missing'],
  [{ ...good, ok: false }, 'failed'],
  [{ ...good, version: 'v0' }, 'version'],
  [{ ...good, measuredAt: now - 100 }, 'stale'],
  [{ ...good, measuredAt: now - 101 }, 'stale'],
  [{ ...good, measuredAt: now + 1 }, 'future'],
  [{ ...good, ok: 'true' }, 'invalid'],
  [{ ...good, measuredAt: Number.NaN }, 'invalid'],
  [{ ...good, measuredAt: Infinity }, 'invalid'],
  [{ ...good, measuredAt: -1 }, 'invalid'],
  [{ ...good, version: '' }, 'invalid'],
  [{ ...good, version: null }, 'invalid'],
  [{ ...good, measuredAt: '1000' }, 'invalid'],
  [{}, 'invalid'],
  ['bad', 'invalid'],
  [[], 'invalid'],
] as const)('rejects observation %j (%s)', async (measurement, reason) => {
  expect(await verdict(input(measurement), false)).toEqual([{ check: 0, reason }])
})

test.each([0, -1, Infinity, Number.NaN])('rejects age limit %s', async (maxAge) => {
  expect(await verdict(input(good, maxAge), false)).toEqual([
    { check: 0, reason: 'invalid-max-age' },
  ])
})

test.each([{ version: '' }, { version: null }, { now: Infinity }, { now: -1 }])(
  'rejects invalid serving context %j',
  async (bad) => {
    expect(await verdict({ ...input(), ...bad }, false)).toEqual([
      { check: null, reason: 'invalid-context' },
    ])
  },
)

test('requires 1 to 64 actual observations', async () => {
  const checks = Array.from({ length: 64 }, () => ({ measurement: good, maxAgeMs: 100 }))
  expect(await verdict({ ...input(), checks }, true)).toEqual([])
  for (const invalid of [[], [...checks, ...input().checks]]) {
    expect(await verdict({ ...input(), checks: invalid }, false)).toEqual([
      { check: null, reason: 'invalid-checks' },
    ])
  }
  expect(await verdict({ ...input(), checks: Array(1) }, false)).toEqual([
    { check: 0, reason: 'invalid-max-age' },
  ])
})

test('read errors and individual failures stay private, even with multiple failed checks', async () => {
  const checks = [
    { measurement: good, maxAgeMs: 100, readError: true },
    { measurement: null, maxAgeMs: 100 },
    { measurement: { ...good, ok: false, privateDetail: 'sensitive' }, maxAgeMs: 100 },
  ]
  expect(await verdict({ ...input(), checks }, false)).toEqual([
    { check: 0, reason: 'read-error' },
    { check: 1, reason: 'missing' },
    { check: 2, reason: 'failed' },
  ])
})

test.each(['development', 'test', 'staging', 'production'])(
  'returns private liveness for %s without propagating request metadata',
  async (environment) => {
    const request = new Request('https://other.example/health', {
      headers: {
        Authorization: 'Bearer credential',
        Cookie: 'session=credential',
        'X-Request-Id': 'private-metadata',
      },
    })
    const response = privateHealthResponse(request, 'example-api', environment)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect([...response.headers.keys()].sort()).toEqual(['cache-control', 'content-type'])
    expect(await response.json()).toStrictEqual({ ok: true, service: 'example-api', environment })
  },
)

test.each([
  ['', 'production'],
  [' ', 'production'],
  [' private-service', 'production'],
  ['private-service ', 'production'],
  [undefined, 'production'],
  ['example-api', undefined],
  ['example-api', ''],
  ['example-api', 'Production'],
  ['example-api', ' production'],
  ['example-api', 'other'],
] as const)(
  'fails closed without disclosing invalid identity %s / %s',
  async (service, environment) => {
    const response = privateHealthResponse(
      new Request('https://example.test/health'),
      service as string,
      environment,
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toStrictEqual({ ok: false })
  },
)

test.each([
  ['https://example.test/', 'GET'],
  ['https://example.test/health/', 'GET'],
  ['https://example.test/health?', 'GET'],
  ['https://example.test/health?probe=1', 'GET'],
  ['https://example.test/health#', 'GET'],
  ['https://example.test/health#fragment', 'GET'],
  ['https://example.test/health', 'HEAD'],
  ['https://example.test/health', 'POST'],
] as const)('rejects non-liveness request %s %s without diagnostics', async (url, method) => {
  const response = privateHealthResponse(new Request(url, { method }), 'private-service', 'bad')
  expect(response.status).toBe(404)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.text()).toBe('')
})

test('rejects upgrade requests and GET requests carrying a body', async () => {
  const upgrade = new Request('https://example.test/health', { headers: { Upgrade: '' } })
  const body = new Request('https://example.test/health')
  Object.defineProperty(body, 'body', { value: new ReadableStream() })

  for (const request of [upgrade, body]) {
    const response = privateHealthResponse(request, 'private-service', 'production')
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toBe('')
  }
})
