import { expect, test, vi } from 'vitest'
import worker from './index'

test('a clean scheduled evaluation reads telemetry before posting the heartbeat', async () => {
  const sql = 'https://api.cloudflare.com/client/v4/analytics/sql'
  const heartbeat = 'https://monitor.example.invalid/fixture'
  const scheduledTime = Date.parse('2026-03-10T12:00:00Z')
  const env = {
    PRODUCTION_ALERTS_CONFIG: JSON.stringify({
      targets: {
        workers: [{ name: 'example-api', label: 'Example API' }],
        databases: [{ id: '00000000-0000-0000-0000-000000000001', label: 'Example DB' }],
      },
    }),
    PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'a'.repeat(32),
    PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'cf'].join(':'),
    SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
    SLACK_CHANNEL_BUGS_ALERT: 'C123456789',
    PRODUCTION_ALERTS_HEARTBEAT_URL: heartbeat,
  }
  const requests: Request[] = []
  const fetch = vi.fn(async (...args: Parameters<typeof globalThis.fetch>) => {
    const request = new Request(...args)
    requests.push(request)
    if (request.url === sql) return Response.json({ data: [], rows: 0 })
    if (request.url === heartbeat) return new Response(null, { status: 204 })
    throw new Error('unexpected fixture request')
  })
  const now = vi.spyOn(Date, 'now').mockReturnValue(scheduledTime + 60_000)
  vi.stubGlobal('fetch', fetch)
  try {
    await worker.scheduled({ scheduledTime }, env)
    expect(requests.map(({ url }) => url)).toEqual([sql, sql, sql, sql, heartbeat])
    const reads = await Promise.all(requests.slice(0, -1).map((request) => request.json()))
    expect(reads).toContainEqual(
      expect.objectContaining({
        params: expect.objectContaining({ worker0: 'example-api' }),
        time_range: { start: '2026-03-10T11:38:00.000Z', end: '2026-03-10T11:58:00.000Z' },
      }),
    )
    expect(requests.at(-1)).toMatchObject({ method: 'POST', body: null })
  } finally {
    vi.unstubAllGlobals()
    now.mockRestore()
  }
})
