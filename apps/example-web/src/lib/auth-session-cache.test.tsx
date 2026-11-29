import { useQuery } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routeTree } from '../routeTree'
import { createApiDispatcher } from '../test/api-mock'
import { createMe } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { ApiError, apiFetch, HttpError } from './api'
import { onSessionUnauthorized, signOutAndClearSession } from './auth'
import { createAppQueryClient } from './query-client'

vi.mock('./api', async () => {
  const actual = await vi.importActual<typeof import('./api')>('./api')
  return { ...actual, apiFetch: vi.fn() }
})

const fetchMock = vi.mocked(apiFetch)
let calls = 0

afterEach(() => {
  fetchMock.mockReset()
  calls = 0
})

function CacheProbe() {
  const plans = useQuery({
    queryKey: ['flows', 'plans', 'org_a'],
    queryFn: async () => {
      calls += 1
      return { plans: [{ planKey: calls === 1 ? 'alice-plan' : 'bob-plan' }] }
    },
  })
  return <span>{plans.data?.plans[0]?.planKey ?? 'empty'}</span>
}

function ProtectedProbe({ queryFn }: { queryFn: () => Promise<string> }) {
  const query = useQuery({ queryKey: ['protected-probe'], queryFn })
  return (
    <button type="button" onClick={() => void query.refetch()}>
      {query.data ?? query.status}
    </button>
  )
}

async function flushQueryNotifications() {
  // Allow React to commit between generations of query notifications.
  for (let turn = 0; turn < 5; turn += 1) {
    await act(() => vi.advanceTimersByTimeAsync(1))
  }
}

it('does not repeat a protected request after a mounted query receives a 401', async () => {
  const qc = createAppQueryClient()
  const queryFn = vi
    .fn(async (): Promise<string> => {
      throw new HttpError(401)
    })
    .mockResolvedValueOnce('alice-plan')

  const view = renderWithAppProviders(<ProtectedProbe queryFn={queryFn} />, { queryClient: qc })
  const refresh = await screen.findByRole('button', { name: 'alice-plan' })
  expect(queryFn).toHaveBeenCalledOnce()

  vi.useFakeTimers()
  try {
    fireEvent.click(refresh)
    await flushQueryNotifications()
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('alice-plan')).toBeNull()
    expect(qc.getQueryData(['protected-probe'])).toBeUndefined()
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

describe('protected session errors', () => {
  const itemsKey = ['items', '']
  const items = [{ id: 'i1', code: 'A', label: 'Private item', description: '', active: true }]

  async function openItems() {
    const readMe = vi.fn(() => bob)
    const readItems = vi.fn(() => ({ items }))
    const api = createApiDispatcher()
      .on('GET', '/api/me', readMe)
      .on('GET', '/api/items', readItems)
      .on('GET', '/health', () => ({ ok: true, environment: 'test', requestId: 'r' }))
    fetchMock.mockImplementation(api.fetch)
    localStorage.setItem('kit.locale', 'en')
    const qc = createAppQueryClient()
    const router = createTestRouter(routeTree, '/app/items', qc)
    renderWithAppProviders(<RouterProvider router={router} />, { queryClient: qc })
    expect(await screen.findByText('Private item')).toBeVisible()
    expect(readMe).toHaveBeenCalledOnce()
    expect(readItems).toHaveBeenCalledOnce()
    return { qc, readMe, readItems, router }
  }

  it.each(['query', 'imperative'] as const)(
    're-reads the principal once and redirects to login after a %s 401',
    async (source) => {
      const { qc, readMe, readItems, router } = await openItems()
      readMe.mockImplementation(() => {
        throw unauthorized
      })
      if (source === 'query') {
        readItems.mockImplementation(() => {
          throw new HttpError(401)
        })
        await act(() => qc.refetchQueries({ queryKey: itemsKey }))
      } else {
        act(() => {
          onSessionUnauthorized(qc, unauthorized)
          onSessionUnauthorized(qc, unauthorized)
        })
      }

      expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible()
      expect(router.state.location.pathname).toBe('/login')
      expect(screen.queryByText('Private item')).toBeNull()
      expect(qc.getQueryData(itemsKey)).toBeUndefined()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(readItems).toHaveBeenCalledTimes(source === 'query' ? 2 : 1)
    },
  )

  it.each([bob.subject, 'user_alice'])(
    'fetches fresh items once when the principal recheck confirms %s',
    async (subject) => {
      const { qc, readMe, readItems, router } = await openItems()
      readMe.mockReturnValue({ ...bob, subject })
      readItems
        .mockImplementationOnce(() => {
          throw new HttpError(401)
        })
        .mockReturnValueOnce({ items: [{ ...items[0]!, label: 'Fresh item' }] })

      vi.useFakeTimers()
      try {
        await act(() => qc.refetchQueries({ queryKey: itemsKey }))
        await flushQueryNotifications()
        expect(readMe).toHaveBeenCalledTimes(2)
        expect(readItems).toHaveBeenCalledTimes(3)
        expect(router.state.location.pathname).toBe('/app/items')
        expect(screen.getByText('Fresh item')).toBeVisible()
        expect(screen.queryByText('Private item')).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('does not start another automatic cycle if the recovered query still returns 401', async () => {
    const { qc, readMe, readItems, router } = await openItems()
    const fail = () => {
      throw new HttpError(401)
    }
    // Bound the repro even if the guard regresses and starts a second cycle.
    readItems.mockImplementationOnce(fail).mockImplementationOnce(fail)

    vi.useFakeTimers()
    try {
      await act(() => qc.refetchQueries({ queryKey: itemsKey }))
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(readItems).toHaveBeenCalledTimes(3)
      expect(router.state.location.pathname).toBe('/app/items')
      expect(qc.getQueryState(itemsKey)).toMatchObject({ status: 'error', data: undefined })
      expect(screen.queryByText('Private item')).toBeNull()

      // An explicit retry can recover and re-arm session detection for this query.
      await act(() => qc.refetchQueries({ queryKey: itemsKey }))
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(readItems).toHaveBeenCalledTimes(4)
      expect(screen.getByText('Private item')).toBeVisible()

      readMe.mockImplementation(() => {
        throw unauthorized
      })
      readItems.mockImplementationOnce(fail)
      await act(() => qc.refetchQueries({ queryKey: itemsKey }))
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(3)
      expect(readItems).toHaveBeenCalledTimes(5)
      expect(router.state.location.pathname).toBe('/login')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not re-read the principal or end the session on a protected 403', async () => {
    const { qc, readMe, readItems, router } = await openItems()
    readItems.mockImplementation(() => {
      throw new HttpError(403)
    })
    await act(() => qc.refetchQueries({ queryKey: itemsKey }))

    expect(router.state.location.pathname).toBe('/app/items')
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
    expect(qc.getQueryData(itemsKey)).toEqual({ items })
    expect(readMe).toHaveBeenCalledOnce()
    expect(readItems).toHaveBeenCalledTimes(2)
  })
})

describe('signOutAndClearSession', () => {
  it('does not keep the previous user plan after sign-out', async () => {
    const api = createApiDispatcher().on('POST', '/api/auth/sign-out', () => ({}))
    fetchMock.mockImplementation(api.fetch)
    const qc = createTestQueryClient()
    const view = renderWithAppProviders(<CacheProbe />, { queryClient: qc })
    expect(await screen.findByText('alice-plan')).toBeTruthy()
    await signOutAndClearSession(qc)
    expect(
      qc
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    ).toEqual([])
    view.rerender(<CacheProbe />)
    expect(screen.queryByText('alice-plan')).toBeNull()
  })
})

const unauthorized = new ApiError(401, {
  error: { code: 'UNAUTHORIZED', message: 'no' },
  requestId: 'r',
})

const bob = createMe({
  subject: 'user_bob',
  email: 'bob@kit.local',
  platformRole: 'staff',
  orgs: [],
  requestId: 'r',
})

describe('sign-in principal boundary', () => {
  it('does not leave the previous principal flows queries readable', async () => {
    let signedIn = false
    const api = createApiDispatcher()
      .on('POST', '/api/auth/sign-in/email', () => {
        signedIn = true
        return {}
      })
      .on('GET', '/api/me', () => {
        if (!signedIn) throw unauthorized
        return bob
      })
      .on('GET', '/health', () => ({ ok: true, environment: 'test', requestId: 'r' }))
      .on('GET', '/api/orgs', () => ({ orgs: [] }))
    fetchMock.mockImplementation(api.fetch)
    localStorage.setItem('kit.locale', 'en')
    const qc = createTestQueryClient()
    qc.setQueryData(['flows', 'plans', 'org_a'], {
      plans: [{ planKey: 'alice-plan' }],
      allowedOperations: { setPlanEnabled: true, createRun: true },
      requestId: 'r',
    })
    const router = createTestRouter(routeTree, '/login', qc)
    renderWithAppProviders(<RouterProvider router={router} />, { queryClient: qc })
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeTruthy()
    await userEvent.type(await screen.findByLabelText('Password'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await vi.waitFor(() => {
      expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeUndefined()
    })
    expect(JSON.stringify(qc.getQueryCache().getAll())).not.toContain('alice-plan')
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe('/admin')
    })
    expect(await screen.findByRole('heading', { name: 'Back-office' })).toBeVisible()
    expect(screen.queryByText(/Something went wrong|Une erreur est survenue/)).toBeNull()
    expect(screen.queryByText('Accès back-office refusé')).toBeNull()
  })

  it('drops cached flows on a protected 401 and ignores the me bootstrap 401', () => {
    const qc = createTestQueryClient()
    qc.setQueryData(['flows', 'plans', 'org_a'], { plans: [{ planKey: 'alice-plan' }] })
    onSessionUnauthorized(qc, unauthorized, ['me'])
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeTruthy()
    onSessionUnauthorized(qc, unauthorized, ['flows', 'plans', 'org_a'])
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeUndefined()
  })

  it('clears protected cache for a non-envelope 401 but not for a generic error', () => {
    const qc = createTestQueryClient()
    qc.setQueryData(['flows', 'plans', 'org_a'], { plans: [{ planKey: 'alice-plan' }] })
    onSessionUnauthorized(qc, new Error('HTTP 401'), ['flows', 'plans', 'org_a'])
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeTruthy()
    onSessionUnauthorized(qc, new HttpError(401), ['flows', 'plans', 'org_a'])
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeUndefined()
  })
})
