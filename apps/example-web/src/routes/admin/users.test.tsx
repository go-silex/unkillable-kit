import type { QueryClient } from '@tanstack/react-query'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch, HttpError } from '../../lib/api'
import { en } from '../../messages/en'
import { createApiDispatcher } from '../../test/api-mock'
import { deferred } from '../../test/deferred'
import { createMe } from '../../test/factories'
import { createTestQueryClient } from '../../test/query-client'
import { renderWithAppProviders } from '../../test/render'
import type { OrgRow } from './orgs'
import { type AdminUser, AdminUsersPage, type AdminUsersPageResponse } from './users'

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

type UsersCache = {
  pages: { items: { name: string }[] }[]
}

function user(
  id: string,
  name: string,
  platformRole: AdminUser['platformRole'] = 'staff',
): AdminUser {
  return {
    id,
    email: `${id}@kit.local`,
    name,
    platformRole,
    createdAt: '2026-01-01T00:00:00.000Z',
  }
}

const ada = user('user_ada', 'Ada Lovelace')
const grace = user('user_grace', 'Grace Hopper')
const katherine = user('user_katherine', 'Katherine Johnson')
const firstPage: AdminUsersPageResponse = {
  items: [ada, grace],
  nextCursor: 'c2',
  requestId: 'page-1',
}
const pageFailure = new HttpError(500)

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

function usersState(client: QueryClient) {
  const state = client.getQueryState<UsersCache>(['admin-users', ''])
  if (!state) throw new Error('admin users query missing')
  return state
}

function pageNames(state: { data?: UsersCache }): string[][] {
  return state.data?.pages.map((page) => page.items.map((item) => item.name)) ?? []
}

function renderUsers(
  onUsers: (path: string) => AdminUsersPageResponse | Promise<AdminUsersPageResponse>,
) {
  const client = createTestQueryClient()
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/me', () => createMe())
      .on('GET', '/api/orgs', () => ({ orgs: [] }) satisfies { orgs: OrgRow[] })
      .on('GET', /^\/api\/admin\/users\?/, ({ path }) => onUsers(path)).fetch,
  )
  renderWithAppProviders(<AdminUsersPage />, { queryClient: client })
  return client
}

describe('AdminUsersPage', () => {
  it('labels staff, super admin and unassigned users on a final page', async () => {
    renderUsers(() => ({
      items: [
        ada,
        user('user_root', 'Root', 'super_admin'),
        user('user_client', 'Unassigned', null),
      ],
      nextCursor: null,
      requestId: 'roles',
    }))

    for (const [name, label] of [
      [ada.name, 'staff'],
      ['Root', 'super_admin'],
      ['Unassigned', 'client'],
    ] as const) {
      const row = (await screen.findByText(name)).closest('li')!
      expect(within(row).getByText(label)).toBeInTheDocument()
    }
    expect(screen.queryByRole('button', { name: en.adminUserLoadMore })).not.toBeInTheDocument()
  })

  it('keeps the initial error without rows or a retry', async () => {
    const client = renderUsers(() => {
      throw pageFailure
    })

    expect(await screen.findByText(pageFailure.message)).toBeInTheDocument()
    expect(screen.queryByText('0 user(s)')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: en.retry })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: en.adminUserLoadMore })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: en.adminUserResend })).not.toBeInTheDocument()
    expect(usersState(client).status).toBe('error')
    expect(usersState(client).data).toBeUndefined()
  })

  it('keeps loaded rows when the next page fails, then retries that page', async () => {
    const nextPages: ReturnType<typeof deferred<AdminUsersPageResponse>>[] = []
    const cursors: string[] = []
    let firstPageReads = 0
    const client = renderUsers((path) => {
      const cursor = new URL(path, 'https://kit.local').searchParams.get('cursor')
      if (!cursor) {
        firstPageReads += 1
        return firstPage
      }
      cursors.push(cursor)
      const gate = deferred<AdminUsersPageResponse>()
      nextPages.push(gate)
      return gate.promise
    })
    const user = userEvent.setup()

    expect(await screen.findByText(ada.name)).toBeInTheDocument()
    expect(screen.getByText(grace.name)).toBeInTheDocument()
    expect(screen.getByText('2 user(s)')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: en.adminUserResend })).toHaveLength(2)
    expect(usersState(client).status).toBe('success')
    expect(pageNames(usersState(client))).toEqual([[ada.name, grace.name]])

    await user.click(screen.getByRole('button', { name: en.adminUserLoadMore }))
    await waitFor(() => expect(nextPages).toHaveLength(1))
    expect(screen.getByRole('button', { name: en.adminUserLoadingMore })).toBeDisabled()
    expect(screen.getByText(ada.name)).toBeInTheDocument()
    expect(screen.getByText('2 user(s)')).toBeInTheDocument()
    expect(usersState(client).status).toBe('success')
    expect(usersState(client).fetchStatus).toBe('fetching')

    const failedGate = nextPages[0]
    if (!failedGate) throw new Error('missing next page')
    await act(async () => {
      failedGate.reject(pageFailure)
    })
    expect(await screen.findByRole('button', { name: en.retry })).toBeEnabled()
    expect(screen.getByRole('alert')).toHaveTextContent(pageFailure.message)
    expect(screen.getByText(ada.name)).toBeInTheDocument()
    expect(screen.getByText(grace.name)).toBeInTheDocument()
    expect(screen.getByText('2 user(s)')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: en.adminUserResend })).toHaveLength(2)
    expect(screen.queryByRole('button', { name: en.adminUserLoadMore })).not.toBeInTheDocument()
    expect(screen.queryByText(en.loading)).not.toBeInTheDocument()
    expect(usersState(client).status).toBe('error')
    expect(usersState(client).fetchStatus).toBe('idle')
    expect(pageNames(usersState(client))).toEqual([[ada.name, grace.name]])
    expect(firstPageReads).toBe(1)
    expect(cursors).toEqual(['c2'])

    await user.click(screen.getByRole('button', { name: en.retry }))
    await waitFor(() => expect(nextPages).toHaveLength(2))
    expect(screen.getByRole('button', { name: en.adminUserLoadingMore })).toBeDisabled()
    expect(screen.getByText(ada.name)).toBeInTheDocument()
    expect(screen.getByText(grace.name)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(pageFailure.message)
    expect(screen.getAllByRole('button', { name: en.adminUserResend })).toHaveLength(2)
    expect(usersState(client).status).toBe('error')
    expect(usersState(client).fetchStatus).toBe('fetching')
    expect(pageNames(usersState(client))).toEqual([[ada.name, grace.name]])
    expect(firstPageReads).toBe(1)
    expect(cursors).toEqual(['c2', 'c2'])

    const recoveredGate = nextPages[1]
    if (!recoveredGate) throw new Error('missing retried page')
    await act(async () => {
      recoveredGate.resolve({
        items: [katherine],
        nextCursor: null,
        requestId: 'page-2',
      })
    })
    expect(await screen.findByText(katherine.name)).toBeInTheDocument()
    expect(screen.getByText(ada.name)).toBeInTheDocument()
    expect(screen.getByText(grace.name)).toBeInTheDocument()
    expect(screen.getByText('3 user(s)')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: en.adminUserResend })).toHaveLength(3)
    expect(screen.queryByText(pageFailure.message)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: en.retry })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: en.adminUserLoadMore })).not.toBeInTheDocument()
    expect(usersState(client).status).toBe('success')
    expect(usersState(client).fetchStatus).toBe('idle')
    expect(pageNames(usersState(client))).toEqual([[ada.name, grace.name], [katherine.name]])
    expect(firstPageReads).toBe(1)
    expect(cursors).toEqual(['c2', 'c2'])
  })
})
