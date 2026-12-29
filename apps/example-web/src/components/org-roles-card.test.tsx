import { act, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import { type OrgRoleRow, useOrgRoles } from '../lib/org-members'
import { en } from '../messages/en'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { OrgRolesCard } from './org-roles-card'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

function Card({ orgId }: { orgId: string }) {
  const roles = useOrgRoles(orgId, true)
  return <OrgRolesCard key={orgId} orgId={orgId} roles={roles} />
}

it('keeps the confirmation on failure and deletes the role on retry', async () => {
  let exists = true
  let attempts = 0
  const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
  vi.mocked(apiFetch).mockImplementation((path, init) => {
    if (init?.method === 'DELETE') {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('failed'))
      exists = false
      return Promise.resolve({})
    }
    if (String(path).endsWith('/roles'))
      return Promise.resolve({
        roles: exists
          ? [{ id: 'r1', key: 'custom', name: 'Custom', isSystem: false, grants: [] }]
          : [],
      } satisfies { roles: OrgRoleRow[] })
    throw new Error(`unexpected ${path}`)
  })
  const view = renderWithAppProviders(<Card orgId="a" />)
  const user = userEvent.setup()
  await view.findByText('Custom')
  await user.click(view.getByRole('button', { name: en.delete }))
  const dialog = view.getByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: en.delete }))
  await waitFor(() => expect(errorToast).toHaveBeenCalledTimes(1))
  expect(view.getByRole('alertdialog')).toBeInTheDocument()
  expect(view.getAllByText('Custom')).toHaveLength(2)
  await user.click(within(dialog).getByRole('button', { name: en.delete }))
  await waitFor(() => expect(view.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(view.queryByText('Custom')).not.toBeInTheDocument()
  expect(view.getByLabelText(en.orgRoleKey)).toHaveFocus()
})

it.each(['success', 'failure'] as const)(
  'does not toast a pending deletion %s after changing Organization',
  async (outcome) => {
    let resolve!: (value: unknown) => void
    let reject!: (reason: Error) => void
    const pending = new Promise<unknown>((done, fail) => {
      resolve = done
      reject = fail
    })
    const successToast = vi.spyOn(toast, 'success').mockImplementation(() => '')
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => '')
    vi.mocked(apiFetch).mockImplementation((path, init) => {
      if (init?.method === 'DELETE') return pending
      if (String(path).endsWith('/roles'))
        return Promise.resolve({
          roles: [{ id: 'r1', key: 'custom', name: 'Custom', isSystem: false, grants: [] }],
        } satisfies { roles: OrgRoleRow[] })
      throw new Error(`unexpected ${path}`)
    })
    const qc = createTestQueryClient()
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    const view = renderWithAppProviders(<Card orgId="a" />, { queryClient: qc })
    const user = userEvent.setup()
    await view.findByText('Custom')
    await user.click(view.getByRole('button', { name: en.delete }))
    await user.click(within(view.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
    view.rerender(<Card orgId="b" />)
    await view.findByText('Custom')
    await act(async () => {
      if (outcome === 'success') resolve({})
      else reject(new Error('failed'))
    })
    if (outcome === 'success')
      await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['org-roles', 'a'] }))
    expect(successToast).not.toHaveBeenCalled()
    expect(errorToast).not.toHaveBeenCalled()
  },
)

it('does not carry a pending grant or draft to another Organization', async () => {
  let resolve!: (value: unknown) => void
  const pending = new Promise<unknown>((done) => {
    resolve = done
  })
  vi.mocked(apiFetch).mockImplementation((path, init) => {
    if (init?.method === 'PATCH') return pending
    if (String(path).endsWith('/roles'))
      return Promise.resolve({
        roles: [
          {
            id: 'r1',
            key: 'custom',
            name: 'Custom',
            isSystem: false,
            grants: [{ moduleId: 'notes', access: 'read' }],
          },
        ],
      } satisfies { roles: OrgRoleRow[] })
    throw new Error(`unexpected ${path}`)
  })
  const qc = createTestQueryClient()
  const invalidate = vi.spyOn(qc, 'invalidateQueries')
  const view = renderWithAppProviders(<Card orgId="a" />, { queryClient: qc })
  const select = await view.findByRole('combobox', { name: /notes/i })
  const user = userEvent.setup()
  await user.click(select)
  await user.click(await view.findByRole('option', { name: /write/i }))
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/orgs/a/roles/r1/grants/notes', expect.anything()),
  )
  view.rerender(<Card orgId="b" />)
  await waitFor(() =>
    expect(view.getByRole('combobox', { name: /notes/i }).textContent).toMatch(/read/i),
  )
  await act(async () => {
    resolve({})
  })
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['org-roles', 'a'] }))
  expect(view.getByRole('combobox', { name: /notes/i }).textContent).toMatch(/read/i)
})
