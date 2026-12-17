import { describe, expect, it, vi } from 'vitest'
import { createBrowserTracer, type TracedRequest, type TracedRequestSpan } from './browser-trace'
import { parseTraceparent } from './trace-context'

const API = 'https://api.example.test'
const MARKER = 'fixture-marker-value'

interface WireSpan {
  traceId: string
  spanId: string
  method: string
  status: number
  durationMs: number
  ageMs: number
}

type Outcome = { status: number } | { error: unknown }

function harness(
  options: {
    sendStatus?: number | (() => Promise<number>)
    maxSpansPerPage?: number
    pauseMs?: number
    sendTimeoutMs?: number
  } = {},
) {
  let clock = 1000
  const batches: string[] = []
  const signals: AbortSignal[] = []
  const send = vi.fn(
    async (body: string, signal: AbortSignal, _context: { unloading: boolean }) => {
      batches.push(body)
      signals.push(signal)
      const status = options.sendStatus ?? 204
      return typeof status === 'function' ? status() : status
    },
  )
  const listeners = new Map<string, () => void>()
  const target = {
    addEventListener: vi.fn((type: string, listener: () => void) => listeners.set(type, listener)),
    removeEventListener: vi.fn((type: string) => listeners.delete(type)),
  }
  const tracer = createBrowserTracer({
    send,
    propagateTo: [API],
    now: () => clock,
    target: target as unknown as EventTarget,
    flushDelayMs: 1_000_000,
    maxSpansPerPage: options.maxSpansPerPage,
    pauseMs: options.pauseMs,
    sendTimeoutMs: options.sendTimeoutMs,
  })
  /** One instrumented call lasting 25 ms, as a Kit request builder makes it. */
  const call = (
    request: Partial<TracedRequest> = {},
    outcome: Outcome = { status: 200 },
  ): TracedRequestSpan | null => {
    const span = tracer.start({
      url: `${API}/x`,
      method: 'GET',
      redirect: 'error',
      mode: undefined,
      ...request,
    })
    clock += 25
    span?.end(outcome)
    return span
  }
  const spans = (): WireSpan[] =>
    batches.flatMap((batch) => {
      const parsed: { spans: WireSpan[] } = JSON.parse(batch)
      return parsed.spans
    })
  return {
    tracer,
    call,
    batches,
    signals,
    send,
    spans,
    target,
    listeners,
    advance: (ms: number) => {
      clock += ms
    },
  }
}

describe('createBrowserTracer defaults', () => {
  it('sends queued spans after the flush delay', async () => {
    vi.useFakeTimers()
    const send = vi.fn(async () => 204)
    const target = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
    try {
      const tracer = createBrowserTracer({
        send,
        propagateTo: [API],
        target: target as unknown as EventTarget,
        flushDelayMs: 500,
      })
      const span = tracer.start({
        url: `${API}/api/items`,
        method: 'GET',
        redirect: 'error',
        mode: undefined,
      })
      expect(span).not.toBeNull()
      span!.end({ status: 200 })
      expect(send).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(500)
      expect(send).toHaveBeenCalledOnce()
      tracer.teardown()
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

describe('createBrowserTracer start', () => {
  it('returns an unsampled traceparent for an approved origin that never follows redirects', () => {
    const { call } = harness()
    for (const redirect of ['error', 'manual'] as const) {
      const span = call({ redirect })
      expect(parseTraceparent(span!.traceparent)).not.toBeNull()
      expect(span!.traceparent).toMatch(/-00$/)
    }
  })

  it('returns null for follow mode, case variants, other origins, no-cors and bad URLs', async () => {
    const { call, batches, tracer } = harness()
    const untraced: Array<Partial<TracedRequest>> = [
      { redirect: 'follow' },
      { redirect: 'FOLLOW' as RequestRedirect },
      { redirect: 'Manual' as RequestRedirect },
      { url: 'https://other.example.test/x' },
      { url: `http://api.example.test/x` },
      { mode: 'no-cors' },
      { url: '/relative' },
      { url: 'http://[bad' },
    ]
    for (const request of untraced) expect(call(request)).toBeNull()
    await tracer.flush()
    expect(batches).toHaveLength(0)
  })

  it('never resolves a relative URL itself, even with a document base on the approved origin', () => {
    vi.stubGlobal('document', { baseURI: `${API}/app/` })
    try {
      const { call } = harness()
      expect(call({ url: '/api/items' })).toBeNull()
      expect(call({ url: `${API}/api/items` })).not.toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses a fresh trace per request and the returned ids match the relayed span', async () => {
    const { call, spans, tracer } = harness()
    const [one, two] = [call(), call()].map((span) => parseTraceparent(span!.traceparent))
    await tracer.flush()
    expect(one!.traceId).not.toBe(two!.traceId)
    expect(spans().map((span) => [span.traceId, span.spanId])).toEqual([
      [one!.traceId, one!.parentSpanId],
      [two!.traceId, two!.parentSpanId],
    ])
  })

  it('relays exactly traceId, spanId, method, status, durationMs and ageMs', async () => {
    const { call, batches, advance, tracer } = harness()
    call({ url: `${API}/${MARKER}?q=${MARKER}`, method: 'PATCH' })
    advance(300)
    await tracer.flush()
    expect(batches).toHaveLength(1)
    expect(batches[0]).not.toContain(MARKER)
    expect(batches[0]).not.toContain('example.test')
    const [span] = JSON.parse(batches[0]!).spans
    expect(Object.keys(span).sort()).toEqual(
      ['ageMs', 'durationMs', 'method', 'spanId', 'status', 'traceId'].sort(),
    )
    expect(span).toMatchObject({ method: 'PATCH', status: 200, durationMs: 25, ageMs: 300 })
  })

  it('records status 0 for a rejection and ignores a second end', async () => {
    const { call, spans, tracer } = harness()
    const span = call({}, { error: new Error('offline') })
    span!.end({ status: 200 })
    await tracer.flush()
    expect(spans()).toHaveLength(1)
    expect(spans()[0]).toMatchObject({ status: 0, durationMs: 25 })
  })

  it('maps unknown methods to _OTHER', async () => {
    const { call, spans, tracer } = harness()
    call({ method: 'PURGE' })
    await tracer.flush()
    expect(spans()[0]!.method).toBe('_OTHER')
  })

  it('sends batches of at most 10 spans', async () => {
    const { call, batches, tracer } = harness()
    for (let i = 0; i < 12; i += 1) call()
    await tracer.flush()
    expect(batches.map((batch) => JSON.parse(batch).spans.length)).toEqual([10, 2])
  })

  it('drops spans older than the relay accepts', async () => {
    const { call, send, advance, tracer } = harness()
    call()
    advance(600_001)
    await tracer.flush()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('createBrowserTracer relay control', () => {
  it('stops tracing for good when the relay answers 404', async () => {
    const { call, send, tracer } = harness({ sendStatus: 404 })
    call()
    await tracer.flush()
    expect(call()).toBeNull()
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('pauses on 429 for pauseMs, dropping the queue, then resumes', async () => {
    const { call, send, advance, tracer } = harness({ sendStatus: 429, pauseMs: 5000 })
    call()
    await tracer.flush()
    expect(call()).toBeNull()
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(1)
    advance(5000)
    expect(call()).not.toBeNull()
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('keeps tracing after a failed delivery and never throws from flush', async () => {
    const { call, send, tracer } = harness({
      sendStatus: () => Promise.reject(new Error('offline')),
    })
    call()
    await expect(tracer.flush()).resolves.toBeUndefined()
    call()
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('drops a batch whose relay request outlives sendTimeoutMs and keeps draining', async () => {
    let first = true
    const { call, send, signals, tracer } = harness({
      sendTimeoutMs: 10,
      sendStatus: () => {
        if (!first) return Promise.resolve(204)
        first = false
        return new Promise<number>(() => {})
      },
    })
    call()
    await tracer.flush()
    expect(signals[0]!.aborted).toBe(true)
    call()
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('stops recording after maxSpansPerPage', async () => {
    const { call, spans, tracer } = harness({ maxSpansPerPage: 2 })
    const started = [call(), call(), call(), call()].map((span) => span !== null)
    await tracer.flush()
    expect(spans()).toHaveLength(2)
    expect(started).toEqual([true, true, false, false])
  })

  it('sends queued spans on pagehide, marked as unloading only there', async () => {
    const { call, listeners, send, tracer } = harness()
    call()
    await tracer.flush()
    expect(send.mock.calls[0]![2]).toEqual({ unloading: false })
    call()
    expect(send).toHaveBeenCalledTimes(1)
    listeners.get('pagehide')!()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]![2]).toEqual({ unloading: true })
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('ignores non-HTTPS propagation origins, so an upgraded request never carries trace context', () => {
    const tracer = createBrowserTracer({
      send: async () => 204,
      propagateTo: ['http://api.example.test', 'https://api.example.test/path', API],
      target: new EventTarget(),
    })
    const start = (url: string) =>
      tracer.start({ url, method: 'GET', redirect: 'error', mode: undefined })
    expect(start('http://api.example.test/x')).toBeNull()
    expect(start(`${API}/x`)).not.toBeNull()
    tracer.teardown()
  })

  it('teardown drops the queue, removes the listener and starts nothing afterwards', async () => {
    const { call, tracer, target, listeners, send } = harness()
    const open = tracer.start({
      url: `${API}/x`,
      method: 'GET',
      redirect: 'error',
      mode: undefined,
    })
    call()
    tracer.teardown()
    tracer.teardown()
    open!.end({ status: 200 })
    expect(target.removeEventListener).toHaveBeenCalledTimes(1)
    expect(listeners.has('pagehide')).toBe(false)
    expect(call()).toBeNull()
    await tracer.flush()
    expect(send).not.toHaveBeenCalled()
  })
})
