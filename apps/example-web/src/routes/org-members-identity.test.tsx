import type { QueryClient } from '@tanstack/react-query'
import { createRootRoute, createRoute, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import type {
  OrgInvitationsResponse,
  OrgMembersResponse,
  OrgRolesResponse,
} from '../lib/org-members'
import { createMe, createMeOrg } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { OrgMembersPage } from './org-members'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

function renderMembers(queryClient: QueryClient, orgId: string) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/orgs/$orgId/members',
    component: OrgMembersPage,
  })
  const router = createTestRouter(
    root.addChildren([route]),
    `/app/orgs/${orgId}/members`,
    queryClient,
  )
  const view = renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
  return { router, view }
}

const expiresAt = '2026-03-05T12:00:00.000Z'

it.each(['en', 'fr'] as const)(
  'formats a pending invitation expiry in the %s app locale',
  async (locale) => {
    localStorage.setItem('kit.locale', locale)
    const orgId = 'org_1'
    const qc = createTestQueryClient()
    for (const key of [['me'], ['org-roles'], ['org-members'], ['org-invitations']] as const) {
      qc.setQueryDefaults(key, { staleTime: Infinity })
    }
    qc.setQueryData(['me'], createMe({ orgs: [createMeOrg({ id: orgId, role: 'admin' })] }))
    qc.setQueryData(['org-roles', orgId], { roles: [] })
    qc.setQueryData(['org-members', orgId], { members: [] })
    qc.setQueryData(['org-invitations', orgId], {
      invitations: [
        {
          id: 'inv_1',
          email: 'guest@kit.local',
          role: 'member',
          status: 'pending',
          expiresAt,
        },
      ],
    })
    const { view } = renderMembers(qc, orgId)
    const email = await view.findByText('guest@kit.local')
    expect(email.nextElementSibling?.textContent).toContain(
      new Date(expiresAt).toLocaleDateString(locale),
    )
  },
)

it.each(['resolve', 'reject'] as const)(
  'isolates B draft and pending grant when A %s after a route switch',
  async (outcome) => {
    let finishA!: (value: unknown) => void
    let rejectA!: (error: unknown) => void
    let finishB!: (value: unknown) => void
    const a = new Promise<unknown>((resolve, reject) => {
      finishA = resolve
      rejectA = reject
    })
    const b = new Promise<unknown>((resolve) => {
      finishB = resolve
    })
    const orgs = ['a', 'b'].map((id) => createMeOrg({ id, name: id, slug: id, role: 'admin' }))
    const me = createMe({ orgs })
    const roles = {
      roles: [
        {
          id: 'r',
          key: 'custom',
          name: 'Custom',
          isSystem: false,
          grants: [{ moduleId: 'notes', access: 'read' }],
        },
      ],
    } satisfies OrgRolesResponse
    const members = { members: [] } satisfies OrgMembersResponse
    const invitations = { invitations: [] } satisfies OrgInvitationsResponse
    const qc = createTestQueryClient()
    qc.setQueryData(['me'], me)
    for (const org of ['a', 'b']) {
      qc.setQueryData(['org-roles', org], roles)
      qc.setQueryData(['org-members', org], members)
      qc.setQueryData(['org-invitations', org], invitations)
    }
    vi.mocked(apiFetch).mockImplementation((path, init) => {
      if (init?.method === 'PATCH') return path.includes('/a/') ? a : b
      if (path === '/api/me') return Promise.resolve(me)
      if (path.endsWith('/roles')) return Promise.resolve(roles)
      if (path.endsWith('/members')) return Promise.resolve(members)
      if (path.endsWith('/invitations')) return Promise.resolve(invitations)
      throw new Error(`unexpected ${path}`)
    })
    const { router, view } = renderMembers(qc, 'a')
    const user = userEvent.setup()
    const grant = await view.findByRole('combobox', { name: /notes/i })
    fireEvent.change(view.getByPlaceholderText('lead'), { target: { value: 'draft-a' } })
    await user.click(grant)
    await user.click(await view.findByRole('option', { name: /write/i }))
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/orgs/a/roles/r/grants/notes', expect.anything()),
    )
    await act(async () => {
      await router.navigate({ to: '/app/orgs/$orgId/members', params: { orgId: 'b' } })
    })
    await waitFor(() =>
      expect((view.getByPlaceholderText('lead') as HTMLInputElement).value).toBe(''),
    )
    fireEvent.change(view.getByPlaceholderText('lead'), { target: { value: 'draft-b' } })
    const bGrant = await view.findByRole('combobox', { name: /notes/i })
    expect(bGrant.textContent).toMatch(/read/i)
    await user.click(bGrant)
    await user.click(await view.findByRole('option', { name: /disabled/i }))
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/orgs/b/roles/r/grants/notes', expect.anything()),
    )
    await act(async () => {
      if (outcome === 'resolve') finishA({})
      else rejectA(new Error('rejected'))
    })
    await waitFor(() =>
      expect(view.getByRole('combobox', { name: /notes/i }).textContent).toMatch(/disabled/i),
    )
    expect((view.getByPlaceholderText('lead') as HTMLInputElement).value).toBe('draft-b')
    await act(async () => {
      finishB({})
    })
  },
)
