import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import type { MeResponse } from '../lib/auth'
import type { NotesResponse } from '../lib/notes'
import { en } from '../messages/en'
import { createApiDispatcher } from '../test/api-mock'
import { createMe, createNote } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { ItemsPage, type ItemsResponse } from './items'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    apiFetch: vi.fn(),
  }
})

const fetchMock = vi.mocked(apiFetch)

function itemsOf(items: ItemsResponse['items']): ItemsResponse {
  return { items }
}

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/items', () => itemsOf([]))
      .on('POST', '/api/items', () => ({ item: { id: 'i1' } })).fetch,
  )
})

afterEach(() => {
  fetchMock.mockReset()
})

function meWith(orgs: MeResponse['orgs']): MeResponse {
  return createMe({
    subject: 'user_x',
    email: 'x@kit.local',
    orgs,
    requestId: 'r',
  })
}

const adminOrg = {
  id: 'org_acme',
  name: 'Acme',
  slug: 'acme',
  kind: 'client' as const,
  status: 'active' as const,
  role: 'admin' as const,
}

const readerOrg = { ...adminOrg, role: 'reader' as const }

describe('ItemsPage write chrome', () => {
  it('shows create when role is reader (personal kennel)', async () => {
    renderWithAppProviders(<ItemsPage />, { me: meWith([readerOrg]) })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    expect(screen.getAllByRole('button', { name: en.itemCreate }).length).toBeGreaterThan(0)
  })

  it('shows create when there is no active org', async () => {
    renderWithAppProviders(<ItemsPage />, { me: meWith([]) })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    expect(screen.getAllByRole('button', { name: en.itemCreate }).length).toBeGreaterThan(0)
  })

  it('still GETs /api/items without an org header when an org is active', async () => {
    renderWithAppProviders(<ItemsPage />, { me: meWith([adminOrg]) })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    const listCall = fetchMock.mock.calls.find(([url]) => String(url).startsWith('/api/items'))
    expect(listCall).toBeDefined()
    expect(new Headers(listCall?.[1]?.headers).has('X-Org-Id')).toBe(false)
  })

  it('does not send X-Org-Id on create (personal kennel)', async () => {
    renderWithAppProviders(<ItemsPage />, { me: meWith([adminOrg]) })
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    fetchMock.mockClear()

    const user = userEvent.setup()
    await user.click(screen.getAllByRole('button', { name: en.itemCreate })[0]!)
    const fields = screen.getAllByRole('textbox')
    await user.type(fields[0]!, 'sku-one')
    await user.type(fields[1]!, 'One')
    await user.click(screen.getByRole('button', { name: en.save }))

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled()
    })
    const post = fetchMock.mock.calls.find(([, init]) => {
      const method = (init as { method?: string } | undefined)?.method
      return method === 'POST'
    })
    expect(post).toBeTruthy()
    const postInit = post?.[1] as { headers?: Record<string, string> } | undefined
    expect(postInit?.headers?.['X-Org-Id']).toBeUndefined()
  })
})

describe('ItemsPage deletion', () => {
  const first = { id: 'i1', code: 'ONE', label: 'First item', description: '', active: true }
  const second = { id: 'i2', code: 'TWO', label: 'Second item', description: '', active: true }

  async function confirmSecond() {
    const user = userEvent.setup()
    const row = (await screen.findByText('Second item')).closest('tr')!
    await user.click(within(row).getAllByRole('button')[1]!)
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('TWO — Second item')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: en.delete }))
  }

  it('hides the new create action when a refresh empties the list under confirmation', async () => {
    const user = userEvent.setup()
    const queryClient = createTestQueryClient()
    let empty = false
    fetchMock.mockImplementation(
      createApiDispatcher().on('GET', '/api/items', () => itemsOf(empty ? [] : [second])).fetch,
    )
    renderWithAppProviders(<ItemsPage />, { queryClient, me: meWith([adminOrg]) })
    const row = (await screen.findByText('Second item')).closest('tr')!
    const status = screen.getByRole('status')
    await user.click(within(row).getAllByRole('button')[1]!)
    const dialog = screen.getByRole('alertdialog')

    empty = true
    await queryClient.invalidateQueries({ queryKey: ['items'] })
    await screen.findByText(en.itemEmptyDescription)
    expect(screen.getByRole('alertdialog')).toBe(dialog)
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveTextContent(en.itemEmptyTitle)
    expect(screen.queryByRole('button', { name: en.itemCreate })).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: en.cancel }))
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: en.itemCreate })).toHaveLength(2),
    )
  })

  it('announces the empty state through the existing status after deleting the last item', async () => {
    let deleted = false
    fetchMock.mockImplementation(
      createApiDispatcher()
        .on('GET', '/api/items', () => itemsOf(deleted ? [] : [second]))
        .on('DELETE', '/api/items/i2', () => {
          deleted = true
          return {}
        }).fetch,
    )
    renderWithAppProviders(<ItemsPage />, { me: meWith([adminOrg]) })
    await screen.findByText('Second item')
    const status = screen.getByRole('status')
    await confirmSecond()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.getByRole('status')).toBe(status)
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent(en.itemEmptyTitle)
  })

  it('retains the item and confirmation on failure without an unhandled rejection', async () => {
    const error = new Error('delete failed')
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      fetchMock.mockImplementation(
        createApiDispatcher()
          .on('GET', '/api/items', () => itemsOf([first, second]))
          .on('DELETE', '/api/items/i2', () => Promise.reject(error)).fetch,
      )
      renderWithAppProviders(<ItemsPage />, { me: meWith([adminOrg]) })
      await confirmSecond()
      await waitFor(() => expect(errorToast).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).toEqual([])
      expect(screen.getByText('Second item')).toBeInTheDocument()
      expect(screen.getByRole('alertdialog')).toHaveTextContent('TWO — Second item')
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('closes only after the successful deletion refreshes the list without an org header', async () => {
    let releaseRefresh!: (value: ItemsResponse) => void
    const refresh = new Promise<ItemsResponse>((resolve) => {
      releaseRefresh = resolve
    })
    let reads = 0
    fetchMock.mockImplementation(
      createApiDispatcher()
        .on('GET', '/api/items', () => (++reads === 1 ? itemsOf([first, second]) : refresh))
        .on('DELETE', '/api/items/i2', () => ({})).fetch,
    )
    renderWithAppProviders(<ItemsPage />, { me: meWith([adminOrg]) })
    await confirmSecond()
    await waitFor(() => expect(reads).toBe(2))
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByText('Second item')).toBeInTheDocument()
    const request = fetchMock.mock.calls.find(
      ([path, init]) => path === '/api/items/i2' && init?.method === 'DELETE',
    )
    expect(request).toBeDefined()
    expect(new Headers(request?.[1]?.headers).has('X-Org-Id')).toBe(false)
    releaseRefresh(itemsOf([first]))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(screen.queryByText('Second item')).not.toBeInTheDocument()
    expect(screen.getByText('First item')).toBeInTheDocument()
  })
})

describe('ItemsPage catalog cache', () => {
  const alpha = { id: 'i1', code: 'ALP', label: 'Alpha', description: '', active: true }
  const beta = { id: 'i2', code: 'BET', label: 'Beta', description: '', active: true }
  const created = { id: 'i3', code: 'alp-new', label: 'Alpha new', description: '', active: true }

  it('refreshes filtered and default lists after a mutation when search is cleared inside staleTime', async () => {
    const queryClient = createTestQueryClient()
    queryClient.setQueryDefaults(['items'], { staleTime: 10_000 })
    const notes = {
      notes: [createNote({ id: 'n1', title: 'Keep' })],
    } satisfies NotesResponse
    queryClient.setQueryData(['notes'], notes)

    let catalog = [alpha, beta]
    fetchMock.mockImplementation(
      createApiDispatcher()
        .on('GET', /^\/api\/items(\?.*)?$/, ({ path }) => {
          const q = new URL(path, 'https://kit.local').searchParams.get('q')?.toLowerCase() ?? ''
          const items = q
            ? catalog.filter(
                (item) =>
                  item.code.toLowerCase().includes(q) || item.label.toLowerCase().includes(q),
              )
            : catalog
          return itemsOf(items.map((item) => ({ ...item })))
        })
        .on('POST', '/api/items', () => {
          catalog = [...catalog, created]
          return { item: { id: created.id } }
        }).fetch,
    )

    const user = userEvent.setup()
    renderWithAppProviders(<ItemsPage />, { queryClient, me: meWith([adminOrg]) })
    await screen.findByText('Alpha')
    expect(screen.getByText('Beta')).toBeInTheDocument()

    const search = screen.getByPlaceholderText(en.itemSearchPlaceholder)
    await user.type(search, 'Alp')
    await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())
    expect(screen.getByText('Alpha')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: en.itemCreate }))
    const dialog = screen.getByRole('dialog')
    const fields = within(dialog).getAllByRole('textbox')
    await user.type(fields[0]!, 'alp-new')
    await user.type(fields[1]!, 'Alpha new')
    await user.click(within(dialog).getByRole('button', { name: en.save }))

    expect(await screen.findByText('Alpha new')).toBeInTheDocument()
    expect(screen.queryByText('Beta')).not.toBeInTheDocument()
    expect(queryClient.getQueryData(['items', 'Alp'])).toEqual({
      items: [alpha, created],
    })

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.clear(search)
    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(screen.getByText('Alpha new')).toBeInTheDocument()
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(search).toHaveValue('')
    expect(queryClient.getQueryData(['items', ''])).toEqual({
      items: [alpha, beta, created],
    })
    expect(queryClient.getQueryData(['items', 'Alp'])).toEqual({
      items: [alpha, created],
    })
    expect(queryClient.getQueryState(['notes'])?.isInvalidated).toBe(false)
    expect(queryClient.getQueryData(['notes'])).toEqual(notes)
  })
})
