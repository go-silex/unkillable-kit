import { describe, expect, it, vi } from 'vitest'
import { type ApiRequestSpan, type ApiRequestTracer, createApiClient } from './index'

const BASE = 'https://api.example.test'
const CALLER = `00-${'c'.repeat(32)}-${'d'.repeat(16)}-01`
const TRACER = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-00`

function client(span: ApiRequestSpan | null, respond = async () => Response.json({ ok: true })) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => respond())
  const start = vi.fn<ApiRequestTracer['start']>(() => span)
  const { apiFetch } = createApiClient({
    baseUrl: BASE,
    fetch: fetch as unknown as typeof globalThis.fetch,
    trace: { start },
  })
  const sent = (index = 0) => fetch.mock.calls[index]![1]
  return { apiFetch, fetch, start, sent }
}

describe('createApiClient trace option', () => {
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
