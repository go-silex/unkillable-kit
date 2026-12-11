import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app'
import { DEMO_EMAIL } from './seed/demo-data'
import { seedDemoEnv } from './test/api-fixture'
import { businessSessionCookie } from './test/business-session.test-support'
import { createMemoryEnv } from './test/memory-env'

const ORIGIN = 'http://localhost:5173'

async function login(_app: ReturnType<typeof createApp>, env: ReturnType<typeof createMemoryEnv>) {
  await seedDemoEnv(env, { notes: false, environment: 'test' })
  return businessSessionCookie(env, DEMO_EMAIL)
}

describe('jobs ping route', () => {
  it('requires auth', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const res = await app.request(
      '/api/jobs/ping',
      { method: 'POST', headers: { Origin: ORIGIN } },
      env,
    )
    expect(res.status).toBe(401)
  })

  it('enqueues when DEMO_QUEUE present', async () => {
    const app = createApp()
    const env = createMemoryEnv() as ReturnType<typeof createMemoryEnv> & {
      DEMO_QUEUE: { send: ReturnType<typeof vi.fn> }
    }
    const send = vi.fn().mockResolvedValue(undefined)
    env.DEMO_QUEUE = { send }
    const cookie = await login(app, env)
    const res = await app.request(
      '/api/jobs/ping',
      {
        method: 'POST',
        headers: { cookie, Origin: ORIGIN, 'content-type': 'application/json' },
      },
      env,
    )
    expect(res.status).toBe(202)
    const body = (await res.json()) as { enqueued: boolean }
    expect(body.enqueued).toBe(true)
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'demo.ping' }))
  })

  it('logs only allowlisted diagnostics when the queue rejects an enqueue', async () => {
    const app = createApp()
    const fixture = 'queue-diagnostic-fixture-1781ee'
    const send = vi.fn().mockRejectedValue(new Error(fixture))
    const env = Object.assign(createMemoryEnv(), { DEMO_QUEUE: { send } })
    const cookie = await login(app, env)
    const requestId = 'req_queue_diagnostic'
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await app.request(
        '/api/jobs/ping',
        { method: 'POST', headers: { cookie, Origin: ORIGIN, 'x-request-id': requestId } },
        env,
      )
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
        requestId,
      })
      expect(log.mock.calls.some((args) => args.some((arg) => String(arg).includes(fixture)))).toBe(
        false,
      )
      expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual({
        time: expect.any(String),
        level: 'error',
        msg: 'demo_queue_send_failed',
        service: 'example-api',
        requestId,
        code: 'INTERNAL_ERROR',
      })
    } finally {
      log.mockRestore()
    }
  })
})
