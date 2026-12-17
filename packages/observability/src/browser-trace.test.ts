import { describe, expect, it, vi } from 'vitest'
import { createBrowserTracer } from './browser-trace'
import { parseTraceparent } from './trace-context'

const API = 'https://api.example.test'
const MARKER = 'fixture-marker-value'
const NO_FOLLOW: RequestInit = { redirect: 'error' }

interface WireSpan {
  traceId: string
  spanId: string
  method: string
  status: number
  durationMs: number
  ageMs: number
}

function harness(
  options: {
    respond?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    sendStatus?: number | (() => Promise<number>)
    maxSpansPerPage?: number
    pauseMs?: number
    sendTimeoutMs?: number
  } = {},
) {
  let clock = 1000
  const calls: Array<{ input: RequestInfo | URL; init?: RequestInit }> = []
  const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init })
    clock += 25
    return options.respond ? options.respond(input, init) : new Response('ok', { status: 200 })
  })
  const batches: string[] = []
  const signals: AbortSignal[] = []
  const send = vi.fn(async (body: string, signal: AbortSignal) => {
    batches.push(body)
    signals.push(signal)
    const status = options.sendStatus ?? 204
    return typeof status === 'function' ? status() : status
  })
  const listeners = new Map<string, () => void>()
  const target = {
    addEventListener: vi.fn((type: string, listener: () => void) => listeners.set(type, listener)),
    removeEventListener: vi.fn((type: string) => listeners.delete(type)),
  }
  const tracer = createBrowserTracer({
    send,
    propagateTo: [API],
    fetch: transport as typeof fetch,
    now: () => clock,
    target: target as unknown as EventTarget,
    flushDelayMs: 1_000_000,
    maxSpansPerPage: options.maxSpansPerPage,
    pauseMs: options.pauseMs,
    sendTimeoutMs: options.sendTimeoutMs,
  })
  const spans = (): WireSpan[] =>
    batches.flatMap((batch) => {
      const parsed: { spans: WireSpan[] } = JSON.parse(batch)
      return parsed.spans
    })
  return {
    tracer,
    calls,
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

function headersOf(call: { input: RequestInfo | URL; init?: RequestInit } | undefined): Headers {
  return call?.input instanceof Request ? call.input.headers : new Headers(call?.init?.headers)
}

function sent(call: { input: RequestInfo | URL } | undefined): Request {
  expect(call?.input).toBeInstanceOf(Request)
  return call!.input as Request
}

describe('createBrowserTracer defaults', () => {
  it('sends queued spans after the flush delay through the global fetch', async () => {
    vi.useFakeTimers()
    const globalFetch = vi.fn(async () => new Response('ok', { status: 200 }))
    vi.stubGlobal('fetch', globalFetch)
    const send = vi.fn(async () => 204)
    const target = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
    try {
      const tracer = createBrowserTracer({
        send,
        propagateTo: [API],
        target: target as unknown as EventTarget,
        flushDelayMs: 500,
      })
      await tracer.fetch(`${API}/items`, NO_FOLLOW)
      expect(globalFetch).toHaveBeenCalledOnce()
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

describe('createBrowserTracer fetch', () => {
  it('adds an unsampled traceparent for an approved origin and keeps caller headers', async () => {
    const { tracer, calls } = harness()
    await tracer.fetch(`${API}/items`, {
      method: 'POST',
      headers: { 'x-extra': MARKER },
      body: 'b',
      redirect: 'manual',
    })
    const headers = headersOf(calls[0])
    expect(parseTraceparent(headers.get('traceparent'))).not.toBeNull()
    expect(headers.get('traceparent')).toMatch(/-00$/)
    expect(headers.get('x-extra')).toBe(MARKER)
    expect(sent(calls[0]).method).toBe('POST')
    expect(await sent(calls[0]).text()).toBe('b')
  })

  it('leaves arguments the Request constructor rejects to fetch, as given', async () => {
    const { tracer, calls } = harness()
    const init = { ...NO_FOLLOW, headers: [['bad header', 'x']] } as RequestInit
    await tracer.fetch(`${API}/x`, init).catch(() => undefined)
    expect(calls[0]!.input).toBe(`${API}/x`)
    expect(calls[0]!.init).toBe(init)
  })

  it('sends a redirect-following request untraced, without a caller traceparent', async () => {
    const { tracer, calls, batches } = harness()
    await tracer.fetch(`${API}/items`, {
      method: 'POST',
      body: 'b',
      headers: { traceparent: MARKER, 'x-extra': MARKER },
    })
    await tracer.fetch(new Request(`${API}/items`))
    await tracer.flush()
    expect(sent(calls[0]).method).toBe('POST')
    expect(await sent(calls[0]).text()).toBe('b')
    expect(headersOf(calls[0]).has('traceparent')).toBe(false)
    expect(headersOf(calls[0]).get('x-extra')).toBe(MARKER)
    expect(sent(calls[1]).redirect).toBe('follow')
    expect(headersOf(calls[1]).has('traceparent')).toBe(false)
    expect(batches).toHaveLength(0)
  })

  it('sends the request it checked, keeping the redirect mode and referrer policy', async () => {
    const { tracer, calls } = harness()
    // An options object whose redirect mode comes from its prototype, as RequestInit allows.
    await tracer.fetch(`${API}/items`, Object.create({ redirect: 'manual' }) as RequestInit)
    await tracer.fetch(
      new Request(`${API}/items`, { redirect: 'error', referrerPolicy: 'no-referrer' }),
    )
    expect(calls.map((call) => call.init)).toEqual([undefined, undefined])
    expect(calls.map((call) => sent(call).redirect)).toEqual(['manual', 'error'])
    expect(sent(calls[1]).referrerPolicy).toBe('no-referrer')
    expect(calls.every((call) => headersOf(call).has('traceparent'))).toBe(true)
  })

  it('uses a fresh trace per request and the sent ids match the relayed span', async () => {
    const { tracer, calls, spans } = harness()
    await tracer.fetch(`${API}/a`, NO_FOLLOW)
    await tracer.fetch(`${API}/b`, NO_FOLLOW)
    await tracer.flush()
    const [one, two] = calls.map((call) => parseTraceparent(headersOf(call).get('traceparent')))
    expect(one!.traceId).not.toBe(two!.traceId)
    expect(spans().map((span) => [span.traceId, span.spanId])).toEqual([
      [one!.traceId, one!.parentSpanId],
      [two!.traceId, two!.parentSpanId],
    ])
  })

  it('reads headers from a Request input', async () => {
    const { tracer, calls } = harness()
    await tracer.fetch(
      new Request(`${API}/r`, { headers: { 'x-extra': MARKER }, redirect: 'manual' }),
    )
    const headers = headersOf(calls[0])
    expect(headers.get('x-extra')).toBe(MARKER)
    expect(headers.has('traceparent')).toBe(true)
  })

  it('passes other origins through unchanged without a span', async () => {
    const { tracer, calls, batches } = harness()
    await tracer.fetch('https://other.example.test/x', {
      headers: { 'x-extra': MARKER, traceparent: MARKER },
      ...NO_FOLLOW,
    })
    await tracer.flush()
    expect(sent(calls[0]).url).toBe('https://other.example.test/x')
    expect(headersOf(calls[0]).get('x-extra')).toBe(MARKER)
    expect(headersOf(calls[0]).has('traceparent')).toBe(false)
    expect(batches).toHaveLength(0)
  })

  it('returns the same Response and rethrows the same rejection', async () => {
    const response = new Response('body', { status: 201 })
    const ok = harness({ respond: async () => response })
    expect(await ok.tracer.fetch(`${API}/x`, NO_FOLLOW)).toBe(response)

    const failure = new TypeError('offline')
    const bad = harness({ respond: () => Promise.reject(failure) })
    await expect(bad.tracer.fetch(`${API}/x`, NO_FOLLOW)).rejects.toBe(failure)
  })

  it('relays exactly traceId, spanId, method, status, durationMs and ageMs', async () => {
    const { tracer, batches, advance } = harness()
    await tracer.fetch(`${API}/${MARKER}?q=${MARKER}`, {
      method: 'PATCH',
      headers: { 'x-extra': MARKER },
      body: MARKER,
      redirect: 'error',
    })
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

  it('records status 0 for a network failure', async () => {
    const { tracer, spans } = harness({ respond: () => Promise.reject(new Error('offline')) })
    await tracer.fetch(`${API}/x`, NO_FOLLOW).catch(() => undefined)
    await tracer.flush()
    expect(spans()[0]).toMatchObject({ status: 0, durationMs: 25 })
  })

  it('maps unknown methods to _OTHER', async () => {
    const { tracer, spans } = harness()
    await tracer.fetch(`${API}/x`, { method: 'PURGE', redirect: 'manual' })
    await tracer.flush()
    expect(spans()[0]!.method).toBe('_OTHER')
  })

  it('sends batches of at most 10 spans', async () => {
    const { tracer, batches } = harness()
    for (let i = 0; i < 12; i += 1) await tracer.fetch(`${API}/x`, NO_FOLLOW)
    await tracer.flush()
    expect(batches.map((batch) => JSON.parse(batch).spans.length)).toEqual([10, 2])
  })

  it('drops spans older than the relay accepts', async () => {
    const { tracer, send, advance } = harness()
    await tracer.fetch(`${API}/x`, NO_FOLLOW)
    advance(600_001)
    await tracer.flush()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('createBrowserTracer relay control', () => {
  it('stops tracing for good when the relay answers 404', async () => {
    const { tracer, calls, send } = harness({ sendStatus: 404 })
    await tracer.fetch(`${API}/a`, NO_FOLLOW)
    await tracer.flush()
    await tracer.fetch(`${API}/b`, NO_FOLLOW)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(headersOf(calls[1]).has('traceparent')).toBe(false)
  })

  it('pauses on 429 for pauseMs, dropping the queue, then resumes', async () => {
    const { tracer, send, calls, advance } = harness({ sendStatus: 429, pauseMs: 5000 })
    await tracer.fetch(`${API}/a`, NO_FOLLOW)
    await tracer.flush()
    await tracer.fetch(`${API}/b`, { ...NO_FOLLOW, headers: { traceparent: MARKER } })
    expect(headersOf(calls[1]).has('traceparent')).toBe(false)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(1)
    advance(5000)
    await tracer.fetch(`${API}/c`, NO_FOLLOW)
    expect(headersOf(calls[2]).has('traceparent')).toBe(true)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('keeps tracing after a failed delivery and never throws from flush', async () => {
    const { tracer, send } = harness({ sendStatus: () => Promise.reject(new Error('offline')) })
    await tracer.fetch(`${API}/a`, NO_FOLLOW)
    await expect(tracer.flush()).resolves.toBeUndefined()
    await tracer.fetch(`${API}/b`, NO_FOLLOW)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('drops a batch whose relay request outlives sendTimeoutMs and keeps draining', async () => {
    let first = true
    const { tracer, send, signals } = harness({
      sendTimeoutMs: 10,
      sendStatus: () => {
        if (!first) return Promise.resolve(204)
        first = false
        return new Promise<number>(() => {})
      },
    })
    await tracer.fetch(`${API}/a`, NO_FOLLOW)
    await tracer.flush()
    expect(signals[0]!.aborted).toBe(true)
    await tracer.fetch(`${API}/b`, NO_FOLLOW)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('stops recording after maxSpansPerPage', async () => {
    const { tracer, calls, spans } = harness({ maxSpansPerPage: 2 })
    for (let i = 0; i < 4; i += 1) {
      await tracer.fetch(`${API}/x`, { ...NO_FOLLOW, headers: { traceparent: MARKER } })
    }
    await tracer.flush()
    expect(spans()).toHaveLength(2)
    expect(headersOf(calls[0]).get('traceparent')).not.toBe(MARKER)
    expect(calls.map((call) => headersOf(call).has('traceparent'))).toEqual([
      true,
      true,
      false,
      false,
    ])
  })

  it('sends queued spans on pagehide', async () => {
    const { tracer, listeners, send } = harness()
    await tracer.fetch(`${API}/x`, NO_FOLLOW)
    expect(send).not.toHaveBeenCalled()
    listeners.get('pagehide')!()
    expect(send).toHaveBeenCalledTimes(1)
    await tracer.flush()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('teardown drops the queue, removes the listener and passes later fetches through', async () => {
    const { tracer, target, listeners, send, calls } = harness()
    await tracer.fetch(`${API}/x`, NO_FOLLOW)
    tracer.teardown()
    tracer.teardown()
    expect(target.removeEventListener).toHaveBeenCalledTimes(1)
    expect(listeners.has('pagehide')).toBe(false)
    await tracer.flush()
    await tracer.fetch(`${API}/y`, { ...NO_FOLLOW, headers: { traceparent: MARKER } })
    await tracer.flush()
    expect(send).not.toHaveBeenCalled()
    expect(headersOf(calls[1]).has('traceparent')).toBe(false)
  })
})
