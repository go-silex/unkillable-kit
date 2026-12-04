import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { type ProductionAlertsEnv, scheduled } from './index'

const slot = Date.UTC(2026, 2, 10, 12)
const deadline = slot + 5 * 60_000
const heartbeat = 'https://monitor.example.test/synthetic-inbox?source=cron'
const sql = 'https://api.cloudflare.com/client/v4/analytics/sql'
const slack = 'https://slack.com/api/chat.postMessage'
const worker = 'example-worker'
const env: ProductionAlertsEnv = {
  PRODUCTION_ALERTS_CONFIG: JSON.stringify({
    targets: {
      workers: [{ name: worker, label: 'Example Worker' }],
      databases: [{ id: '00000000-0000-0000-0000-000000000001', label: 'Example Database' }],
    },
  }),
  PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'a'.repeat(32),
  PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'analytics'].join(':'),
  SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
  SLACK_CHANNEL_BUGS_ALERT: 'C123456789',
  PRODUCTION_ALERTS_HEARTBEAT_URL: heartbeat,
}
const privateFailure = () => new Error(heartbeat, { cause: new Error(heartbeat) })
let now: number

beforeEach(() => {
  now = slot + 4 * 60_000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function provider(
  options: {
    breach?: boolean
    analyticsError?: boolean
    closeRead?: () => void
    slack?: () => Promise<Response>
    heartbeat?: (signal: AbortSignal) => Response | Promise<Response>
  } = {},
) {
  const calls: string[] = []
  const sqlWindows: unknown[] = []
  const pings: Request[] = []
  vi.stubGlobal('fetch', async function (this: unknown, input: string | URL, init: RequestInit) {
    const url = String(input)
    calls.push(url)
    switch (url) {
      case sql: {
        if (this !== globalThis) throw new Error('Expected global fetch receiver')
        const { query, time_range } = JSON.parse(String(init.body))
        sqlWindows.push(time_range)
        options.closeRead?.()
        if (options.analyticsError && String(query).includes('message LIKE')) {
          return new Response(heartbeat, { status: 503 })
        }
        const data =
          options.breach && String(query).includes('invocationType')
            ? [{ scriptName: worker, count: '5' }]
            : []
        return Response.json({ data, rows: data.length })
      }
      case slack: {
        const reply = await (options.slack?.() ?? Response.json({ ok: true }))
        return Object.assign(reply, {
          async json() {
            const body = await Response.prototype.json.call(reply)
            calls.push('Slack responded')
            return body
          },
        })
      }
      case heartbeat: {
        const ping = new Request(input, init)
        pings.push(ping)
        return options.heartbeat?.(ping.signal) ?? new Response(null, { status: 204 })
      }
      default:
        throw new Error('Unexpected request destination')
    }
  })
  return { calls, sqlWindows, pings }
}

const invoke = (bindings = env) => scheduled({ scheduledTime: slot }, bindings)

function expectSlotWindow(windows: unknown[]) {
  expect(windows).toEqual(
    Array.from({ length: 4 }, () => ({
      start: '2026-03-10T11:38:00.000Z',
      end: '2026-03-10T11:58:00.000Z',
    })),
  )
}

async function expectSafeFailure(invocation: Promise<void>, message: string) {
  await expect(invocation).rejects.toMatchObject({ message })
  const thrown = await invocation.catch((error: unknown) => error)
  expect(thrown).toBeInstanceOf(Error)
  expect((thrown as Error).cause).toBeUndefined()
  expect(String(thrown)).not.toContain('synthetic-inbox')
}

test('a delayed, healthy evaluation reads the scheduled UTC window and posts one empty HTTPS heartbeat', async () => {
  const { calls, sqlWindows, pings } = provider()
  await invoke()
  expectSlotWindow(sqlWindows)
  expect(calls).toEqual([sql, sql, sql, sql, heartbeat])
  expect(pings[0].method).toBe('POST')
  expect(pings[0].body).toBeNull()
  expect(pings[0].redirect).toBe('manual')
  expect([...pings[0].headers]).toEqual([])
})

test('a confirmed breach sends the heartbeat only after Slack confirms delivery', async () => {
  const { calls } = provider({ breach: true })
  await invoke()
  expect(calls).toEqual([sql, sql, sql, sql, slack, 'Slack responded', heartbeat])
})

test('a partial Analytics failure may still post to Slack but never reports completion', async () => {
  const { calls } = provider({ breach: true, analyticsError: true })
  await expectSafeFailure(
    invoke(),
    'Production alerts evaluation failed: Worker D1 errors: Cloudflare Analytics SQL HTTP 503',
  )
  expect(calls).toEqual([sql, sql, sql, sql, slack, 'Slack responded'])
})

test('a Slack failure after an alert attempt does not report completion', async () => {
  const { calls } = provider({
    breach: true,
    slack: async () => Response.json({ ok: false, error: heartbeat }),
  })
  await expectSafeFailure(
    invoke(),
    'Production alerts evaluation failed: Slack did not confirm delivery; check the bot credentials and channel',
  )
  expect(calls).toEqual([sql, sql, sql, sql, slack, 'Slack responded'])
})

test('an invalid evaluator configuration throws without reading or reporting completion', async () => {
  const { calls } = provider()
  await expectSafeFailure(
    invoke({ ...env, PRODUCTION_ALERTS_CONFIG: heartbeat }),
    'Invalid JSON in config/product/production-alerts.json',
  )
  expect(calls).toEqual([])
})

test.each([
  '',
  'not a URL synthetic-inbox',
  'http://monitor.example.test/synthetic-inbox',
  'https://fixture-user@monitor.example.test/synthetic-inbox',
  'https://@monitor.example.test/synthetic-inbox',
  'https://monitor.example.test/synthetic-inbox#',
  'https://[malformed/synthetic-inbox',
])('rejects an unsafe heartbeat binding before any effects (%s)', async (url) => {
  const { calls } = provider()
  await expectSafeFailure(
    invoke({ ...env, PRODUCTION_ALERTS_HEARTBEAT_URL: url }),
    'Missing or invalid PRODUCTION_ALERTS_HEARTBEAT_URL',
  )
  expect(calls).toEqual([])
})

test('an already overdue invocation evaluates its original slot but sends no heartbeat', async () => {
  now = deadline + 1
  const { calls, sqlWindows } = provider()
  await expectSafeFailure(invoke(), 'Production alerts heartbeat deadline expired after evaluation')
  expectSlotWindow(sqlWindows)
  expect(calls).toEqual([sql, sql, sql, sql])
})

test('consuming the remaining budget during evaluation never sends at the exact cutoff', async () => {
  const { calls } = provider({
    closeRead: () => {
      now = deadline
    },
  })
  await expectSafeFailure(invoke(), 'Production alerts heartbeat deadline expired after evaluation')
  expect(calls).toEqual([sql, sql, sql, sql])
})

test('a clock frozen during evaluation is sampled again on the next timer turn before posting', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const { calls } = provider()
    now = deadline - 1
    setTimeout(() => {
      now = deadline
    }, 0)
    const completion = invoke().catch((error: unknown) => error)
    await vi.runAllTimersAsync()
    expect(calls).toEqual([sql, sql, sql, sql])
    expect(await completion).toMatchObject({
      message: 'Production alerts heartbeat deadline expired after evaluation',
    })
  } finally {
    vi.useRealTimers()
  }
})

test.each([302, 563])(
  'an HTTP %s heartbeat response fails without retry or diagnostics from the response',
  async (status) => {
    const { calls } = provider({ heartbeat: () => new Response(heartbeat, { status }) })
    await expectSafeFailure(invoke(), 'Production alerts heartbeat failed')
    expect(calls).toEqual([sql, sql, sql, sql, heartbeat])
  },
)

test('a rejected heartbeat transport neither leaks the URL or cause nor retries', async () => {
  const { calls } = provider({
    heartbeat: () => {
      throw privateFailure()
    },
  })
  await expectSafeFailure(invoke(), 'Production alerts heartbeat failed')
  expect(calls).toEqual([sql, sql, sql, sql, heartbeat])
})

test('a heartbeat with only 20 ms left aborts the pending transport without retry', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  const { calls, pings } = provider({
    closeRead: () => {
      now = deadline - 20
    },
    heartbeat: (signal) =>
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(privateFailure()), { once: true })
      }),
  })
  await expectSafeFailure(invoke(), 'Production alerts heartbeat timed out')
  expect(timeout).toHaveBeenLastCalledWith(20)
  expect(pings[0].signal.aborted).toBe(true)
  expect(calls).toEqual([sql, sql, sql, sql, heartbeat])
})

test('a heartbeat response observed at the cutoff does not qualify as timely', async () => {
  const { calls } = provider({
    heartbeat: () => {
      now = deadline
      return new Response(null, { status: 204 })
    },
  })
  await expectSafeFailure(invoke(), 'Production alerts heartbeat timed out')
  expect(calls).toEqual([sql, sql, sql, sql, heartbeat])
})
