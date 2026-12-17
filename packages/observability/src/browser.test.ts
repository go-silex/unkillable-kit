import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installBrowserCapture } from './browser'

const FIXTURE = 'diagnostic-fixture-7d1c0b'

interface SentBody {
  reports: unknown[]
}

function errorEvent(error: unknown): Event {
  return Object.assign(new Event('error', { cancelable: true }), { error, message: FIXTURE })
}

function rejectionEvent(reason: unknown): Event {
  return Object.assign(new Event('unhandledrejection', { cancelable: true }), { reason })
}

function setup(statuses: number[] = []) {
  const target = new EventTarget()
  const add = vi.spyOn(target, 'addEventListener')
  const bodies: SentBody[] = []
  const send = vi.fn(async (body: string) => {
    bodies.push(JSON.parse(body))
    return statuses.shift() ?? 202
  })
  return { target, add, bodies, send }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('installBrowserCapture', () => {
  it('reports unhandled errors and rejections without changing default behavior', async () => {
    const { target, bodies, send } = setup()
    const capture = installBrowserCapture({ send, target })
    const error = errorEvent(new TypeError(FIXTURE))
    const rejection = rejectionEvent(FIXTURE)
    const opaque = errorEvent(null)
    target.dispatchEvent(error)
    target.dispatchEvent(rejection)
    target.dispatchEvent(opaque)
    expect([error, rejection, opaque].map((event) => event.defaultPrevented)).toEqual([
      false,
      false,
      false,
    ])
    await vi.advanceTimersByTimeAsync(1000)
    expect(bodies).toEqual([
      { reports: [{ errorType: 'TypeError' }, { errorType: 'NonError' }, { errorType: 'Opaque' }] },
    ])
    expect(JSON.stringify(bodies)).not.toContain(FIXTURE)
    capture.teardown()
  })

  it('sends explicit reports with a well-formed location and drops malformed ones', async () => {
    const { target, bodies, send } = setup()
    const capture = installBrowserCapture({ send, target })
    capture.report(new RangeError(FIXTURE), { location: 'web.route-error' })
    capture.report(new Error(FIXTURE), { location: '/orders/42?ref=fixture' })
    await capture.flush()
    expect(bodies).toEqual([
      {
        reports: [{ errorType: 'RangeError', location: 'web.route-error' }, { errorType: 'Error' }],
      },
    ])
    capture.teardown()
  })

  it('returns the active handle instead of adding duplicate listeners', () => {
    const { target, add, send } = setup()
    const first = installBrowserCapture({ send, target })
    expect(installBrowserCapture({ send, target })).toBe(first)
    expect(add).toHaveBeenCalledTimes(3)
    first.teardown()
    first.teardown()
    const second = installBrowserCapture({ send, target })
    expect(second).not.toBe(first)
    expect(add).toHaveBeenCalledTimes(6)
    second.teardown()
  })

  it('stops listening and drops queued reports on teardown', async () => {
    const { target, send } = setup()
    const capture = installBrowserCapture({ send, target })
    capture.report(new Error('queued'))
    capture.teardown()
    target.dispatchEvent(errorEvent(new Error('late')))
    capture.report(new Error('late'))
    await vi.advanceTimersByTimeAsync(5000)
    await capture.flush()
    expect(send).not.toHaveBeenCalled()
  })

  it('caps reports per signature and per page, in batches of at most ten', async () => {
    const { target, bodies, send } = setup()
    const capture = installBrowserCapture({
      send,
      target,
      maxReportsPerPage: 12,
      maxReportsPerSignature: 2,
    })
    for (let i = 0; i < 5; i += 1) capture.report(new TypeError('x'))
    const locations = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'b1', 'b2', 'b3']
    for (const location of locations) capture.report(new Error('x'), { location })
    await capture.flush()
    expect(bodies.map((body) => body.reports.length)).toEqual([10, 2])
    capture.teardown()
  })

  it('disables itself when the relay is not configured', async () => {
    const { target, send } = setup([404])
    const capture = installBrowserCapture({ send, target })
    capture.report(new Error('x'))
    await capture.flush()
    capture.report(new TypeError('x'))
    await capture.flush()
    expect(send).toHaveBeenCalledTimes(1)
    capture.teardown()
  })

  it('pauses after 429 and resumes after the pause', async () => {
    const { target, send } = setup([429])
    const capture = installBrowserCapture({ send, target, pauseMs: 10_000 })
    capture.report(new Error('x'))
    await capture.flush()
    capture.report(new TypeError('dropped while paused'))
    await capture.flush()
    expect(send).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10_000)
    capture.report(new RangeError('x'))
    await capture.flush()
    expect(send).toHaveBeenCalledTimes(2)
    capture.teardown()
  })

  it('swallows transport failures without raising new errors', async () => {
    const target = new EventTarget()
    const send = vi.fn(async () => {
      throw new TypeError('network down')
    })
    const capture = installBrowserCapture({ send, target })
    const onError = vi.fn()
    target.addEventListener('error', onError)
    capture.report(new Error('x'))
    await expect(capture.flush()).resolves.toBeUndefined()
    capture.report(new RangeError('x'))
    await capture.flush()
    expect(send).toHaveBeenCalledTimes(2)
    expect(onError).not.toHaveBeenCalled()
    capture.teardown()
  })

  it('flushes on pagehide', async () => {
    const { target, send } = setup()
    const capture = installBrowserCapture({ send, target })
    capture.report(new Error('x'))
    target.dispatchEvent(new Event('pagehide'))
    expect(send).toHaveBeenCalledTimes(1)
    target.dispatchEvent(new Event('pagehide'))
    expect(send).toHaveBeenCalledTimes(1)
    capture.teardown()
  })

  it('starts queued batches on pagehide while an earlier send is pending', () => {
    const bodies: SentBody[] = []
    const send = vi.fn((body: string) => {
      bodies.push(JSON.parse(body))
      return new Promise<number>(() => {})
    })
    const target = new EventTarget()
    const capture = installBrowserCapture({ send, target })
    capture.report(new Error('x'))
    void capture.flush()
    capture.report(new TypeError('x'))
    target.dispatchEvent(new Event('pagehide'))
    expect(bodies).toEqual([
      { reports: [{ errorType: 'Error' }] },
      { reports: [{ errorType: 'TypeError' }] },
    ])
    capture.teardown()
  })

  it('honors a 404 answered to a pagehide send after the page is restored', async () => {
    const { target, send } = setup([404])
    const capture = installBrowserCapture({ send, target })
    capture.report(new Error('x'))
    target.dispatchEvent(new Event('pagehide'))
    await vi.runAllTimersAsync()
    capture.report(new TypeError('x'))
    await capture.flush()
    expect(send).toHaveBeenCalledTimes(1)
    capture.teardown()
  })

  it('swallows a synchronous send failure on pagehide', () => {
    const target = new EventTarget()
    const capture = installBrowserCapture({
      send: () => {
        throw new Error('transport')
      },
      target,
    })
    capture.report(new Error('x'))
    expect(() => target.dispatchEvent(new Event('pagehide'))).not.toThrow()
    capture.teardown()
  })

  it('ignores a late 404 after teardown and keeps the replacement registered', async () => {
    const target = new EventTarget()
    const add = vi.spyOn(target, 'addEventListener')
    let answer!: (status: number) => void
    const send = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          answer = resolve
        }),
    )
    const first = installBrowserCapture({ send, target })
    first.report(new Error('x'))
    const pending = first.flush()
    first.teardown()
    const replacement = installBrowserCapture({ send: async () => 202, target })
    answer(404)
    await pending
    first.teardown()
    expect(installBrowserCapture({ send, target })).toBe(replacement)
    expect(add).toHaveBeenCalledTimes(6)
    replacement.teardown()
  })

  it('defaults to the global target', () => {
    const add = vi.fn()
    const remove = vi.fn()
    vi.stubGlobal('addEventListener', add)
    vi.stubGlobal('removeEventListener', remove)
    try {
      const capture = installBrowserCapture({ send: async () => 202 })
      expect(add).toHaveBeenCalledWith('error', expect.any(Function))
      capture.teardown()
      expect(remove).toHaveBeenCalledWith('error', expect.any(Function))
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
