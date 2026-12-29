import { RouterProvider } from '@tanstack/react-router'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch, HttpError } from '../lib/api'
import type { HealthResponse } from '../lib/health'
import type { NotesResponse } from '../lib/notes'
import { en } from '../messages/en'
import { routeTree } from '../routeTree'
import { createApiDispatcher } from '../test/api-mock'
import { createMe, createMeOrg } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import type { OrgRow } from './admin/orgs'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

const failure = new HttpError(500)
const me = createMe({
  platformRole: 'staff',
  orgs: [createMeOrg({ name: 'Membership' })],
})
const listed = {
  id: 'org_listed',
  name: 'Listed',
  slug: 'listed',
  kind: 'client',
  status: 'active',
  role: null,
} satisfies OrgRow
const notesEmpty = { notes: [] } satisfies NotesResponse
const notesFilled = {
  notes: [{ id: 'n1', title: 'Kept', body: '', createdAt: 1 }],
} satisfies NotesResponse
const orgsEmpty = { orgs: [] } satisfies { orgs: OrgRow[] }
const orgsFilled = { orgs: [listed] } satisfies { orgs: OrgRow[] }

function listBody(path: string, filled: boolean): NotesResponse | { orgs: OrgRow[] } {
  if (path === '/api/notes') return (filled ? notesFilled : notesEmpty) satisfies NotesResponse
  if (path === '/api/orgs') return (filled ? orgsFilled : orgsEmpty) satisfies { orgs: OrgRow[] }
  throw new Error(`unexpected list ${path}`)
}

const pages = [
  {
    name: 'dashboard notes',
    path: '/app',
    list: '/api/notes',
    key: ['notes'],
    zero: '0',
    kept: '1',
    hidden: [en.empty],
    emptyCopy: [] as string[],
    keptCopy: [] as string[],
  },
  {
    name: 'admin home',
    path: '/admin',
    list: '/api/orgs',
    key: ['orgs'],
    zero: '0',
    kept: '1',
    hidden: [en.orgPickerEmpty],
    emptyCopy: [] as string[],
    keptCopy: [] as string[],
  },
  {
    name: 'admin orgs',
    path: '/admin/orgs',
    list: '/api/orgs',
    key: ['orgs'],
    zero: '0 org(s)',
    kept: '1 org(s)',
    hidden: [en.orgPickerEmpty],
    emptyCopy: [en.orgPickerEmpty],
    keptCopy: [listed.name],
  },
]

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

function mount(path: string, list: (path: string) => unknown) {
  const client = createTestQueryClient()
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on('GET', '/health', () => ({ ok: true, requestId: 'health' }) satisfies HealthResponse)
      .on('GET', '/api/me', () => me)
      .on('GET', '/api/notes', () => list('/api/notes'))
      .on('GET', '/api/orgs', () => list('/api/orgs')).fetch,
  )
  const router = createTestRouter(routeTree, path, client)
  renderWithAppProviders(<RouterProvider router={router} />, { queryClient: client })
  return client
}

it.each(pages)('$name shows the load error, then zero after retry', async (page) => {
  let fail = true
  mount(page.path, (path) => {
    if (path === page.list && fail) throw failure
    return listBody(path, false)
  })
  const user = userEvent.setup()

  expect(await screen.findByText(en.loadFailed)).toBeVisible()
  expect(screen.getByText(failure.message)).toBeVisible()
  expect(screen.getAllByText(en.loadFailed)).toHaveLength(1)
  expect(screen.queryByText(page.zero)).not.toBeInTheDocument()
  for (const text of page.hidden) expect(screen.queryByText(text)).not.toBeInTheDocument()

  fail = false
  await user.click(screen.getByRole('button', { name: en.retry }))
  expect(await screen.findByText(page.zero)).toBeVisible()
  expect(screen.queryByText(en.loadFailed)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: en.retry })).not.toBeInTheDocument()
  for (const text of page.emptyCopy) expect(screen.getByText(text)).toBeVisible()
})

it.each(pages)('$name keeps the loaded count when a refresh fails', async (page) => {
  let fail = false
  const client = mount(page.path, (path) => {
    if (path === page.list && fail) throw failure
    return listBody(path, true)
  })

  expect(await screen.findByText(page.kept)).toBeVisible()
  for (const text of page.keptCopy) expect(screen.getByText(text)).toBeVisible()
  fail = true
  await client.invalidateQueries({ queryKey: page.key })
  expect(screen.getByText(page.kept)).toBeVisible()
  for (const text of page.keptCopy) expect(screen.getByText(text)).toBeVisible()
  expect(screen.queryByText(page.zero)).not.toBeInTheDocument()
  expect(screen.queryByText(en.loadFailed)).not.toBeInTheDocument()
})
