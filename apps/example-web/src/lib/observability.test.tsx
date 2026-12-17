import type { QueryClient } from '@tanstack/react-query'
import { createRootRouteWithContext, RouterProvider } from '@tanstack/react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RouteErrorComponent } from '../components/route-error'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { allowRuntimeError } from '../test/runtime-errors'
import {
  EXCEPTION_RELAY_PATH,
  installExceptionCapture,
  teardownExceptionCapture,
} from './observability'

const FIXTURE = 'diagnostic-fixture-5c2e10'

function relayFetch() {
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(null, { status: 202 }),
  )
  vi.stubGlobal('fetch', fetch)
  return fetch
}

// happy-dom has no PromiseRejectionEvent; listeners read only `reason`.
function rejection(reason: unknown): Event {
  return Object.assign(new Event('unhandledrejection'), { reason })
}

afterEach(() => {
  teardownExceptionCapture()
})

describe('Example Web exception capture', () => {
  it('stays off unless opted in', async () => {
    allowRuntimeError(FIXTURE)
    const fetch = relayFetch()
    expect(installExceptionCapture(false)).toBeNull()
    expect(installExceptionCapture()).toBeNull()
    window.dispatchEvent(rejection(new Error(FIXTURE)))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('relays an unhandled rejection with credentials and only its error type', async () => {
    allowRuntimeError(FIXTURE)
    const fetch = relayFetch()
    const capture = installExceptionCapture(true)
    window.dispatchEvent(rejection(new TypeError(FIXTURE)))
    await capture?.flush()
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(EXCEPTION_RELAY_PATH)
    expect(init).toMatchObject({ method: 'POST', credentials: 'include', keepalive: true })
    expect(JSON.parse(String(init.body))).toEqual({ reports: [{ errorType: 'TypeError' }] })
  })

  it('reports a route error explicitly with its approved location', async () => {
    const fetch = relayFetch()
    const capture = installExceptionCapture(true)
    const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
      component: () => <RouteErrorComponent error={new RangeError(FIXTURE)} reset={() => {}} />,
    })
    const router = createTestRouter(root, '/')
    await router.load()
    renderWithAppProviders(<RouterProvider router={router} />)
    await capture?.flush()
    const [, init] = fetch.mock.calls[0]!
    expect(JSON.parse(String(init.body))).toEqual({
      reports: [{ errorType: 'RangeError', location: 'web.route-error' }],
    })
  })
})
