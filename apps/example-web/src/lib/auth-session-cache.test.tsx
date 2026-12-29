import { useQuery } from '@tanstack/react-query'
import { createRootRoute, createRoute, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuthGate } from '../components/auth-gates'
import type { OrgRow } from '../routes/admin/orgs'
import type { ItemsResponse } from '../routes/items'
import { routeTree } from '../routeTree'
import { createApiDispatcher } from '../test/api-mock'
import { createMe } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { ApiError, apiFetch, HttpError } from './api'
import { onSessionUnauthorized, signOutAndClearSession } from './auth'
import type { HealthResponse } from './health'
import { configureImpersonation, refreshImpersonation } from './impersonation'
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

function ProtectedProbe({
  queryKey,
  queryFn,
}: {
  queryKey: readonly string[]
  queryFn: () => Promise<string>
}) {
  const query = useQuery({ queryKey, queryFn })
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

describe('protected query unmount boundary', () => {
  const key = ['protected-probe']
  const stagesKey = ['stages-probe']

  async function openProbe(principal: typeof bob = bob, withStages = false) {
    const qc = createAppQueryClient()
    const readMe = vi.fn(async () => principal)
    fetchMock.mockImplementation(createApiDispatcher().on('GET', '/api/me', readMe).fetch)
    const queryFn = vi.fn(async () => 'alice-plan')
    const readStages = vi.fn(async () => 'stages')
    const root = createRootRoute()
    const route = createRoute({
      getParentRoute: () => root,
      path: '/app/tasks',
      component: () => (
        <AuthGate>
          {withStages && <ProtectedProbe queryKey={stagesKey} queryFn={readStages} />}
          <ProtectedProbe queryKey={key} queryFn={queryFn} />
        </AuthGate>
      ),
    })
    const login = createRoute({ getParentRoute: () => root, path: '/login' })
    const router = createTestRouter(root.addChildren([route, login]), '/app/tasks', qc)
    configureImpersonation(qc, () => router.invalidate())
    const view = renderWithAppProviders(<RouterProvider router={router} />, { queryClient: qc })
    const refresh = await screen.findByRole('button', { name: 'alice-plan' })
    expect(queryFn).toHaveBeenCalledOnce()
    expect(readMe).toHaveBeenCalledOnce()
    return { qc, readMe, queryFn, readStages, refresh, router, view }
  }

  it('does not repeat a mounted query request while the principal is being checked', async () => {
    const { qc, readMe, queryFn, refresh, view } = await openProbe()
    readMe.mockImplementation(() => new Promise<typeof bob>(() => {}))
    queryFn.mockImplementation(async () => {
      throw new HttpError(401)
    })

    vi.useFakeTimers()
    try {
      fireEvent.click(refresh)
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(queryFn).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('alice-plan')).toBeNull()
      expect(qc.getQueryState(key)).toBeUndefined()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('does not loop when the production fence reconfirms a delegation after a protected 401', async () => {
    const delegated = {
      ...bob,
      impersonation: {
        id: 'delegation',
        mode: 'read' as const,
        organizationId: 'org_a',
        actor: { id: 'user_operator', name: 'Operator' },
        subject: { id: bob.subject, name: 'Bob' },
        startedAt: 1,
        active: true,
      },
    }
    const { qc, readMe, queryFn, refresh, view } = await openProbe(delegated)
    const fail = async () => {
      throw new HttpError(401)
    }
    queryFn.mockImplementationOnce(fail).mockImplementationOnce(fail)

    vi.useFakeTimers()
    try {
      fireEvent.click(refresh)
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(queryFn).toHaveBeenCalledTimes(3)
      expect(qc.getQueryState(key)).toMatchObject({ status: 'error', data: undefined })
      expect(screen.getByRole('button', { name: 'error' })).toBeVisible()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('does not repeat a failing endpoint after another succeeds, but a new 401 can end the session', async () => {
    const { qc, readMe, queryFn, readStages, refresh, router, view } = await openProbe(bob, true)
    const fail = async () => {
      throw unauthorized
    }
    // Cap failures so a regressed loop ends with count assertions, not a timeout.
    queryFn.mockImplementationOnce(fail).mockImplementationOnce(fail)

    vi.useFakeTimers()
    try {
      fireEvent.click(refresh)
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(2)
      expect(queryFn).toHaveBeenCalledTimes(3)
      expect(readStages).toHaveBeenCalledTimes(2)
      expect(qc.getQueryState(key)?.status).toBe('error')
      expect(qc.getQueryState(stagesKey)?.status).toBe('success')

      readMe.mockImplementationOnce(fail)
      readStages.mockImplementationOnce(fail)
      fireEvent.click(screen.getByRole('button', { name: 'stages' }))
      await flushQueryNotifications()
      expect(readMe).toHaveBeenCalledTimes(3)
      expect(queryFn).toHaveBeenCalledTimes(3)
      expect(readStages).toHaveBeenCalledTimes(3)
      expect(router.state.location.pathname).toBe('/login')
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })
})

describe('protected session errors', () => {
  const itemsKey = ['items', '']
  const items = [{ id: 'i1', code: 'A', label: 'Private item', description: '', active: true }]
  const listedItems = { items } satisfies ItemsResponse

  async function openItems() {
    const readMe = vi.fn(() => bob)
    const readItems = vi.fn(() => listedItems)
    const api = createApiDispatcher()
      .on('GET', '/api/me', readMe)
      .on('GET', '/api/items', readItems)
      .on(
        'GET',
        '/health',
        () => ({ ok: true, environment: 'test', requestId: 'r' }) satisfies HealthResponse,
      )
    fetchMock.mockImplementation(api.fetch)
    localStorage.setItem('kit.locale', 'en')
    const qc = createAppQueryClient()
    const router = createTestRouter(routeTree, '/app/items', qc)
    configureImpersonation(qc, () => router.invalidate())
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
      let cacheEvicted = false
      readMe.mockImplementationOnce(() => {
        cacheEvicted = qc.getQueryState(itemsKey) === undefined
        return { ...bob, subject }
      })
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
        expect(cacheEvicted).toBe(true)
        expect(router.state.location.pathname).toBe('/app/items')
        expect(screen.getByText('Fresh item')).toBeVisible()
        expect(screen.queryByText('Private item')).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('drops an open item editor when a background refresh confirms a different principal', async () => {
    const { readMe, readItems } = await openItems()
    const row = screen.getByRole('row', { name: /Private item/ })
    fireEvent.click(within(row).getAllByRole('button')[0]!)
    expect(await screen.findByRole('dialog')).toBeVisible()
    expect(screen.getByDisplayValue('Private item')).toBeVisible()

    readMe.mockReturnValue({ ...bob, subject: 'user_alice' })
    readItems.mockReturnValue({ items: [{ ...items[0]!, label: 'Fresh item' }] })
    await act(() => refreshImpersonation())

    expect(await screen.findByText('Fresh item')).toBeVisible()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByDisplayValue('Private item')).toBeNull()
  })

  it('loads fresh protected data after Retry recovers a failed principal recheck', async () => {
    const { qc, readMe, readItems } = await openItems()
    readMe.mockImplementationOnce(() => {
      throw new HttpError(500)
    })
    readItems
      .mockImplementationOnce(() => {
        throw new HttpError(401)
      })
      .mockReturnValueOnce({ items: [{ ...items[0]!, label: 'Fresh item' }] })

    await act(() => qc.refetchQueries({ queryKey: itemsKey }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Fresh item')).toBeVisible()
    expect(readMe).toHaveBeenCalledTimes(3)
    expect(readItems).toHaveBeenCalledTimes(3)
  })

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
      .on(
        'GET',
        '/health',
        () => ({ ok: true, environment: 'test', requestId: 'r' }) satisfies HealthResponse,
      )
      .on('GET', '/api/orgs', () => ({ orgs: [] }) satisfies { orgs: OrgRow[] })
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
  })

  it('drops cached flows on a protected 401 and ignores the me bootstrap 401', () => {
    const qc = createTestQueryClient()
    qc.setQueryData(['flows', 'plans', 'org_a'], { plans: [{ planKey: 'alice-plan' }] })
    onSessionUnauthorized(qc, unauthorized, qc.getQueryCache().build(qc, { queryKey: ['me'] }))
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeTruthy()
    onSessionUnauthorized(qc, unauthorized)
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeUndefined()
  })

  it('clears protected cache for a non-envelope 401 but not for a generic error', () => {
    const qc = createTestQueryClient()
    qc.setQueryData(['flows', 'plans', 'org_a'], { plans: [{ planKey: 'alice-plan' }] })
    onSessionUnauthorized(qc, new Error('HTTP 401'))
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeTruthy()
    onSessionUnauthorized(qc, new HttpError(401))
    expect(qc.getQueryData(['flows', 'plans', 'org_a'])).toBeUndefined()
  })
})
