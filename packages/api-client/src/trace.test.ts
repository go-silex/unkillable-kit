import { afterEach, describe, expect, it, vi } from 'vitest'
import { type ApiRequestSpan, type ApiRequestTracer, createApiClient } from './index'

const BASE = 'https://api.example.test'
const CALLER = `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`
const TRACER = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`

function client(
  span: ApiRequestSpan | null,
  respond = async () => Response.json({ ok: true }),
  extra: { baseUrl?: string; start?: ApiRequestTracer['start']; onUnauthorized?: () => void } = {},
) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond())
  const start = vi.fn<ApiRequestTracer['start']>(extra.start ?? (() => span))
  const { apiFetch } = createApiClient({
    baseUrl: extra.baseUrl ?? BASE,
    fetch: fetch as unknown as typeof globalThis.fetch,
    trace: { start },
    ...(extra.onUnauthorized ? { onUnauthorized: extra.onUnauthorized } : {}),
  })
  const sent = (index = 0) => fetch.mock.calls[index]![1]
  const sentUrl = (index = 0) => fetch.mock.calls[index]![0]
  return { apiFetch, fetch, start, sent, sentUrl }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createApiClient trace option', () => {
  it('resolves a relative URL once and checks and sends the same absolute URL', async () => {
    vi.stubGlobal('document', { baseURI: 'https://app.example.test/app/' })
    const { apiFetch, start, sentUrl } = client(null, undefined, { baseUrl: '/api' })
    await apiFetch('/items')
    expect(start.mock.calls[0]![0].url).toBe('https://app.example.test/api/items')
    expect(sentUrl()).toBe('https://app.example.test/api/items')
  })

  it('sends an unresolvable relative URL as given, untraced and without a caller traceparent', async () => {
    const { apiFetch, start, sent, sentUrl } = client(
      { traceparent: TRACER, end: vi.fn() },
      undefined,
      {
        baseUrl: '/api',
      },
    )
    await apiFetch('/items', { headers: { traceparent: CALLER } })
    expect(start).not.toHaveBeenCalled()
    expect(sentUrl()).toBe('/api/items')
    expect(new Headers(sent().headers).has('traceparent')).toBe(false)
  })

  it('checks and sends the document-resolved URL for same-scheme references without authority', async () => {
    vi.stubGlobal('document', { baseURI: 'https://app.example.test/app/' })
    for (const [input, resolved] of [
      ['https:api.example.test/items', 'https://app.example.test/app/api.example.test/items'],
      ['https:/api.example.test/items', 'https://app.example.test/api.example.test/items'],
    ] as const) {
      const { apiFetch, start, sentUrl } = client(null, undefined, { baseUrl: '' })
      await apiFetch(input)
      expect(start.mock.calls[0]![0].url).toBe(resolved)
      expect(sentUrl()).toBe(resolved)
    }
  })

  it('sends the call untraced when the span traceparent cannot be read or set', async () => {
    const throwing = {
      end: vi.fn(),
      get traceparent(): string {
        throw new Error('tracer')
      },
    }
    for (const span of [throwing, { traceparent: 'bad\nvalue', end: vi.fn() }]) {
      const { apiFetch, sent } = client(span)
      await expect(apiFetch('/items', { headers: { traceparent: CALLER } })).resolves.toEqual({
        ok: true,
      })
      expect(new Headers(sent().headers).has('traceparent')).toBe(false)
      expect(span.end).not.toHaveBeenCalled()
    }
  })

  it('leaves the redirect mode of a no-cors call unset', async () => {
    const { apiFetch, start, sent } = client(null)
    await apiFetch('/items', { mode: 'no-cors', method: 'POST' })
    expect(sent().redirect).toBeUndefined()
    expect(start.mock.calls[0]![0]).toMatchObject({ mode: 'no-cors', redirect: 'follow' })
  })

  it('sends the call untraced when the tracer start throws', async () => {
    const { apiFetch, sent } = client(null, undefined, {
      start: () => {
        throw new Error('tracer')
      },
    })
    await expect(apiFetch('/items', { headers: { traceparent: CALLER } })).resolves.toEqual({
      ok: true,
    })
    expect(new Headers(sent().headers).has('traceparent')).toBe(false)
  })

  it('keeps results, rejections and onUnauthorized when the span end throws', async () => {
    const end = vi.fn(() => {
      throw new Error('tracer')
    })
    const span = { traceparent: TRACER, end }
    expect(await client(span).apiFetch('/items')).toEqual({ ok: true })
    const failure = new TypeError('offline')
    await expect(client(span, () => Promise.reject(failure)).apiFetch('/items')).rejects.toBe(
      failure,
    )
    const onUnauthorized = vi.fn()
    const unauthorized = client(span, async () => new Response(null, { status: 401 }), {
      onUnauthorized,
    })
    await expect(unauthorized.apiFetch('/items')).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).toHaveBeenCalledOnce()
    expect(end).toHaveBeenCalledTimes(3)
  })

  it('sets the tracer traceparent over a caller value and records the status', async () => {
    const end = vi.fn()
    const { apiFetch, start, sent } = client({ traceparent: TRACER, end })
    await apiFetch('/items', { method: 'POST', body: '{}', headers: { traceparent: CALLER } })
    expect(start).toHaveBeenCalledWith({
      url: `${BASE}/items`,
      method: 'POST',
      redirect: 'error',
      mode: undefined,
    })
    expect(new Headers(sent().headers).get('traceparent')).toBe(TRACER)
    expect(sent()).toMatchObject({ redirect: 'error', credentials: 'include', body: '{}' })
    expect(end).toHaveBeenCalledWith({ status: 200 })
  })

  it('keeps an explicit redirect mode and passes it to the tracer', async () => {
    const { apiFetch, start, sent } = client({ traceparent: TRACER, end: vi.fn() })
    await apiFetch('/items', { redirect: 'manual' })
    expect(start.mock.calls[0]![0].redirect).toBe('manual')
    expect(sent().redirect).toBe('manual')
  })

  it('removes a caller traceparent when the tracer declines the request', async () => {
    const { apiFetch, start, sent } = client(null)
    await apiFetch('/items', {
      redirect: 'follow',
      headers: { TraceParent: CALLER, 'x-keep': 'y' },
    })
    expect(start.mock.calls[0]![0].redirect).toBe('follow')
    const headers = new Headers(sent().headers)
    expect(headers.has('traceparent')).toBe(false)
    expect(headers.get('x-keep')).toBe('y')
    expect(sent().redirect).toBe('follow')
  })

  it('records a rejection and rethrows the same error', async () => {
    const end = vi.fn()
    const failure = new TypeError('offline')
    const { apiFetch } = client({ traceparent: TRACER, end }, () => Promise.reject(failure))
    await expect(apiFetch('/items')).rejects.toBe(failure)
    expect(end).toHaveBeenCalledWith({ error: failure })
  })

  it('records an HTTP error status and keeps the API error', async () => {
    const end = vi.fn()
    const { apiFetch } = client({ traceparent: TRACER, end }, async () =>
      Response.json({ error: { code: 'NOT_FOUND', message: 'Missing' } }, { status: 404 }),
    )
    await expect(apiFetch('/items')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(end).toHaveBeenCalledWith({ status: 404 })
  })

  it('changes nothing without the option', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}))
    const { apiFetch } = createApiClient({
      baseUrl: BASE,
      fetch: fetch as unknown as typeof globalThis.fetch,
    })
    await apiFetch('/items', { headers: { traceparent: CALLER } })
    const init = fetch.mock.calls[0]![1]
    expect(new Headers(init.headers).get('traceparent')).toBe(CALLER)
    expect(init.redirect).toBeUndefined()
  })
})
