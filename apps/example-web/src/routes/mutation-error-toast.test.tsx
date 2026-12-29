import { createRootRoute, createRoute, RouterProvider } from '@tanstack/react-router'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OrgRolesCard } from '../components/org-roles-card'
import { ApiError, apiFetch } from '../lib/api'
import type { NotesResponse } from '../lib/notes'
import { useCreateNote } from '../lib/notes'
import type { Invitation, Member, OrgRoleRow } from '../lib/org-members'
import { useOrgRoles } from '../lib/org-members'
import { createAppQueryClient } from '../lib/query-client'
import { en } from '../messages/en'
import { fr } from '../messages/fr'
import { createApiDispatcher } from '../test/api-mock'
import { deferred } from '../test/deferred'
import { createMe, createMeOrg, createNote } from '../test/factories'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { ItemsPage, type ItemsResponse } from './items'
import { NotesPage } from './notes'
import { OrgMembersPage } from './org-members'
import { type StageRow, TasksPage } from './tasks'
import type { TaskRow } from './tasks-list'

vi.mock('@tanstack/react-router', async () => ({
  ...(await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')),
  useSearch: () => ({}),
}))
vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

const fetchMock = vi.mocked(apiFetch)

function internalError(): ApiError {
  return new ApiError(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } })
}

function fieldError(): ApiError {
  return new ApiError(422, {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Invalid',
      details: { fieldErrors: { title: ['Title is taken'] } },
    },
  })
}

function expectActiveLocaleToast(): void {
  expect(toast.error).toHaveBeenCalledTimes(1)
  expect(toast.error).toHaveBeenCalledWith(en.error, { description: en.errInternal })
}

function UnhandledCreate() {
  const create = useCreateNote()
  return (
    <button type="button" onClick={() => create.mutate({ title: 'New', body: 'body' })}>
      Create
    </button>
  )
}

function RolesCard() {
  const roles = useOrgRoles('org_1', true)
  return <OrgRolesCard orgId="org_1" roles={roles} />
}

const note = createNote({ title: 'Only note', body: 'kept' })
const item = {
  id: 'i1',
  code: 'SKU',
  label: 'First item',
  description: 'draft',
  active: true,
} satisfies ItemsResponse['items'][number]
const role = {
  id: 'r1',
  key: 'custom',
  name: 'Custom',
  isSystem: false,
  grants: [],
} satisfies OrgRoleRow

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  fetchMock.mockReset()
  vi.spyOn(toast, 'error').mockImplementation(() => '')
})

afterEach(() => {
  vi.mocked(toast.error).mockRestore()
})

it('toasts an unhandled mutation once in the default locale', async () => {
  fetchMock.mockRejectedValue(internalError())
  renderWithAppProviders(<UnhandledCreate />, { queryClient: createAppQueryClient() })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
  expect(toast.error).toHaveBeenCalledWith(fr.errInternal)
})

it('shows note field errors inline and does not toast', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/notes', () => ({ notes: [note] }) satisfies NotesResponse)
      .on('POST', '/api/notes', () => Promise.reject(fieldError())).fetch,
  )
  renderWithAppProviders(<NotesPage />, { queryClient: createAppQueryClient() })
  await user.click(await screen.findByRole('button', { name: en.createNote }))
  const dialog = screen.getByRole('dialog')
  await user.type(within(dialog).getByLabelText(en.title), 'Taken')
  await user.click(within(dialog).getByRole('button', { name: en.save }))
  expect(await within(dialog).findByText('Title is taken')).toBeInTheDocument()
  expect(toast.error).not.toHaveBeenCalled()
  expect(within(dialog).getByLabelText(en.title)).toHaveValue('Taken')
})

it('toasts a note create failure once in the active locale and keeps the draft', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/notes', () => ({ notes: [note] }) satisfies NotesResponse)
      .on('POST', '/api/notes', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<NotesPage />, { queryClient: createAppQueryClient() })
  await user.click(await screen.findByRole('button', { name: en.createNote }))
  const dialog = screen.getByRole('dialog')
  await user.type(within(dialog).getByLabelText(en.title), 'Kept')
  await user.click(within(dialog).getByRole('button', { name: en.save }))
  await waitFor(expectActiveLocaleToast)
  expect(dialog).toBeInTheDocument()
  expect(within(dialog).getByLabelText(en.title)).toHaveValue('Kept')
})

it('toasts a note deletion once in the active locale and keeps the confirmation', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/notes', () => ({ notes: [note] }) satisfies NotesResponse)
      .on('DELETE', '/api/notes/n1', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<NotesPage />, { queryClient: createAppQueryClient() })
  const row = await screen.findByRole('row', { name: /Only note/ })
  await user.click(within(row).getByRole('button', { name: en.delete }))
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByRole('alertdialog')).toHaveTextContent(note.title)
})

it('toasts an item deletion once in the active locale', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/items', () => ({ items: [item] }) satisfies ItemsResponse)
      .on('DELETE', '/api/items/i1', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<ItemsPage />, { queryClient: createAppQueryClient() })
  const row = (await screen.findByText('First item')).closest('tr')!
  await user.click(within(row).getAllByRole('button')[1]!)
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByRole('alertdialog')).toBeInTheDocument()
})

it.each(['create', 'edit'] as const)(
  'keeps the item %s draft on failure with one toast and no unhandled rejection',
  async (operation) => {
    const user = userEvent.setup()
    const creating = operation === 'create'
    fetchMock.mockImplementation(
      createApiDispatcher()
        .on('GET', '/api/items', () => ({ items: creating ? [] : [item] }) satisfies ItemsResponse)
        .on(creating ? 'POST' : 'PATCH', creating ? '/api/items' : '/api/items/i1', () =>
          Promise.reject(internalError()),
        ).fetch,
    )
    renderWithAppProviders(<ItemsPage />, { queryClient: createAppQueryClient() })
    if (creating) {
      await user.click(screen.getAllByRole('button', { name: en.itemCreate })[0]!)
    } else {
      const row = (await screen.findByText(item.label)).closest('tr')!
      await user.click(within(row).getAllByRole('button')[0]!)
    }
    const dialog = screen.getByRole('dialog')
    const fields = within(dialog).getAllByRole('textbox')
    if (creating) await user.type(fields[0]!, 'sku-one')
    const label = fields[creating ? 1 : 0]!
    await user.clear(label)
    await user.type(label, 'Draft')
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      await user.click(within(dialog).getByRole('button', { name: en.save }))
      await waitFor(expectActiveLocaleToast)
      // Node reports unhandled rejections at the end of the turn.
      const flushed = deferred<void>()
      setTimeout(flushed.resolve, 0)
      await flushed.promise
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
    expect(dialog).toBeInTheDocument()
    if (creating) expect(fields[0]).toHaveValue('sku-one')
    else expect(dialog).toHaveTextContent(en.itemEdit)
    expect(label).toHaveValue('Draft')
  },
)

function renderMembers(dispatcher: ReturnType<typeof createApiDispatcher>) {
  const org = createMeOrg({ id: 'org_1', role: 'admin', name: 'Acme', slug: 'acme' })
  const me = createMe({ orgs: [org] })
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(['me'], me)
  fetchMock.mockImplementation(dispatcher.fetch)
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/orgs/$orgId/members',
    component: OrgMembersPage,
  })
  const router = createTestRouter(root.addChildren([route]), '/app/orgs/org_1/members', queryClient)
  return renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
}

it('toasts an invitation failure once in the active locale', async () => {
  const user = userEvent.setup()
  renderMembers(
    createApiDispatcher()
      .on('GET', '/api/me', () => createMe({ orgs: [createMeOrg({ id: 'org_1', role: 'admin' })] }))
      .on(
        'GET',
        '/api/orgs/org_1/roles',
        () => ({ roles: [role] }) satisfies { roles: OrgRoleRow[] },
      )
      .on('GET', '/api/orgs/org_1/members', () => ({ members: [] }) satisfies { members: Member[] })
      .on(
        'GET',
        '/api/orgs/org_1/invitations',
        () => ({ invitations: [] }) satisfies { invitations: Invitation[] },
      )
      .on('POST', '/api/orgs/org_1/invitations', () => Promise.reject(internalError())),
  )
  await user.type(await screen.findByLabelText(en.email), 'member@example.com')
  await user.click(screen.getByRole('button', { name: en.inviteSubmit }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByLabelText(en.email)).toHaveValue('member@example.com')
})

it('toasts a cancelled invitation once in the active locale', async () => {
  const user = userEvent.setup()
  renderMembers(
    createApiDispatcher()
      .on('GET', '/api/me', () => createMe({ orgs: [createMeOrg({ id: 'org_1', role: 'admin' })] }))
      .on(
        'GET',
        '/api/orgs/org_1/roles',
        () => ({ roles: [role] }) satisfies { roles: OrgRoleRow[] },
      )
      .on('GET', '/api/orgs/org_1/members', () => ({ members: [] }) satisfies { members: Member[] })
      .on(
        'GET',
        '/api/orgs/org_1/invitations',
        () =>
          ({
            invitations: [
              {
                id: 'inv_1',
                email: 'a@kit.local',
                role: 'member',
                status: 'pending',
                expiresAt: '2026-12-31T00:00:00.000Z',
              },
            ],
          }) satisfies { invitations: Invitation[] },
      )
      .on('DELETE', '/api/orgs/org_1/invitations/inv_1', () => Promise.reject(internalError())),
  )
  await user.click(await screen.findByRole('button', { name: en.inviteCancel }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByText('a@kit.local')).toBeInTheDocument()
})

it('toasts a role create failure once in the active locale and keeps the draft', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on(
        'GET',
        '/api/orgs/org_1/roles',
        () => ({ roles: [role] }) satisfies { roles: OrgRoleRow[] },
      )
      .on('POST', '/api/orgs/org_1/roles', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<RolesCard />, { queryClient: createAppQueryClient() })
  await screen.findByText('Custom')
  await user.type(screen.getByLabelText(en.orgRoleKey), 'lead')
  await user.type(screen.getByLabelText(en.orgRoleName), 'Lead')
  await user.click(screen.getByRole('button', { name: en.orgRoleCreate }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByLabelText(en.orgRoleKey)).toHaveValue('lead')
  expect(screen.getByLabelText(en.orgRoleName)).toHaveValue('Lead')
})

it('toasts a role deletion once in the active locale and keeps the confirmation', async () => {
  const user = userEvent.setup()
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on(
        'GET',
        '/api/orgs/org_1/roles',
        () => ({ roles: [role] }) satisfies { roles: OrgRoleRow[] },
      )
      .on('DELETE', '/api/orgs/org_1/roles/r1', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<RolesCard />, { queryClient: createAppQueryClient() })
  await user.click(await screen.findByRole('button', { name: en.delete }))
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
  await waitFor(expectActiveLocaleToast)
  expect(screen.getByRole('alertdialog')).toBeInTheDocument()
})

it('toasts a task create failure once in the active locale', async () => {
  const user = userEvent.setup()
  const org = createMeOrg({ id: 'org_1', role: 'admin' })
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/tasks', () => ({ tasks: [] }) satisfies { tasks: TaskRow[] })
      .on('GET', '/api/tasks/stages', () => ({ stages: [] }) satisfies { stages: StageRow[] })
      .on('POST', '/api/tasks', () => Promise.reject(internalError())).fetch,
  )
  renderWithAppProviders(<TasksPage />, {
    queryClient: createAppQueryClient(),
    me: createMe({ orgs: [org] }),
  })
  await user.click(await screen.findByRole('button', { name: en.taskCreate }))
  const dialog = screen.getByRole('dialog')
  await user.type(within(dialog).getByLabelText(en.taskTitle), 'Ship it')
  await user.click(within(dialog).getByRole('button', { name: en.save }))
  await waitFor(expectActiveLocaleToast)
  expect(within(dialog).getByLabelText(en.taskTitle)).toHaveValue('Ship it')
})
