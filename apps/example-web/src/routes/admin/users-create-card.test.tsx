import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { apiFetch } from '../../lib/api'
import { meQueryKey } from '../../lib/auth'
import { en } from '../../messages/en'
import { createApiDispatcher } from '../../test/api-mock'
import { createMe } from '../../test/factories'
import { createTestQueryClient } from '../../test/query-client'
import { renderWithAppProviders } from '../../test/render'
import { AdminUsersCreateCard } from './users-create-card'

vi.mock('../../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/api')>('../../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}))

const fetchMock = vi.mocked(apiFetch)
const acme = { id: 'org_acme', name: 'Acme', slug: 'acme' }

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  fetchMock.mockReset()
})

function renderCard(platformRole: 'staff' | 'super_admin') {
  const me = createMe({ platformRole, email: 'admin@kit.local' })
  const client = createTestQueryClient()
  client.setQueryData(meQueryKey, me)
  fetchMock.mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/me', () => me)
      .on('GET', '/api/orgs', () => ({ orgs: [acme] }))
      .on('POST', '/api/admin/users', () => ({ id: 'user_new', requestId: 'test' })).fetch,
  )
  renderWithAppProviders(<AdminUsersCreateCard />, { queryClient: client })
}

async function choose(name: string, option: string) {
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox', { name }))
  await user.click(await screen.findByRole('option', { name: option }))
}

async function settleOrgs() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('combobox', { name: en.adminUserOrg }))
  expect(await screen.findByRole('option', { name: 'Acme (acme)' })).toBeTruthy()
  await user.keyboard('{Escape}')
}

async function fillIdentity(email = 'ada@kit.local', name = 'Ada Lovelace') {
  const user = userEvent.setup()
  await user.type(screen.getByLabelText(en.email), email)
  if (name) await user.type(screen.getByLabelText(en.adminUserName), name)
  return user
}

const postBodySchema = z.record(z.string(), z.unknown())

function postedBodies(): Record<string, unknown>[] {
  return fetchMock.mock.calls.flatMap(([path, init]) => {
    if (path !== '/api/admin/users' || init?.method !== 'POST' || typeof init.body !== 'string') {
      return []
    }
    const parsed = postBodySchema.safeParse(JSON.parse(init.body))
    return parsed.success ? [parsed.data] : []
  })
}

function postedBody(): Record<string, unknown> {
  const bodies = postedBodies()
  expect(bodies.length).toBeGreaterThan(0)
  return bodies[bodies.length - 1] ?? {}
}

describe('AdminUsersCreateCard', () => {
  it('keeps create disabled until an email is entered and defaults to no membership', async () => {
    renderCard('super_admin')
    await settleOrgs()
    expect(screen.getByRole('combobox', { name: en.adminUserPlane })).toHaveTextContent(
      en.adminUserPlaneClient,
    )
    expect(screen.getByRole('combobox', { name: en.adminUserOrg })).toHaveTextContent(
      en.adminUserOrgNone,
    )
    expect(screen.queryByLabelText(en.inviteRole)).toBeNull()
    expect(screen.getByRole('checkbox', { name: en.adminUserSendEmail })).toBeChecked()
    expect(screen.getByRole('button', { name: en.adminUserSubmit })).toBeDisabled()

    const user = userEvent.setup()
    await user.type(screen.getByLabelText(en.email), '   ')
    expect(screen.getByRole('button', { name: en.adminUserSubmit })).toBeDisabled()
  })

  it('submits client defaults without a membership', async () => {
    renderCard('super_admin')
    await settleOrgs()
    await fillIdentity('ada@kit.local', '  Ada  ')
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(postedBody()).toEqual({
        email: 'ada@kit.local',
        name: 'Ada',
        platformRole: null,
        sendEmail: true,
      }),
    )
  })

  it('submits the chosen plane, organization, and role', async () => {
    renderCard('super_admin')
    await settleOrgs()
    await fillIdentity()
    await choose(en.adminUserPlane, en.adminUserPlaneSuper)
    await choose(en.adminUserOrg, 'Acme (acme)')
    await choose(en.inviteRole, 'reader')
    await userEvent.click(screen.getByRole('checkbox', { name: en.adminUserSendEmail }))
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(postedBody()).toEqual({
        email: 'ada@kit.local',
        name: 'Ada Lovelace',
        platformRole: 'super_admin',
        memberships: [{ orgId: acme.id, role: 'reader' }],
        sendEmail: false,
      }),
    )
  })

  it('submits staff access and an organization admin membership', async () => {
    renderCard('super_admin')
    await settleOrgs()
    await fillIdentity('staff@kit.local', '')
    await choose(en.adminUserPlane, en.adminUserPlaneStaff)
    await choose(en.adminUserOrg, 'Acme (acme)')
    expect(screen.getByRole('combobox', { name: en.inviteRole })).toHaveTextContent('member')
    await choose(en.inviteRole, 'admin')
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(postedBody()).toEqual({
        email: 'staff@kit.local',
        platformRole: 'staff',
        memberships: [{ orgId: acme.id, role: 'admin' }],
        sendEmail: true,
      }),
    )
  })

  it('omits a platform role when the actor cannot assign one', async () => {
    renderCard('staff')
    await settleOrgs()
    expect(screen.queryByRole('combobox', { name: en.adminUserPlane })).toBeNull()
    await fillIdentity('client@kit.local', '')
    await choose(en.adminUserOrg, 'Acme (acme)')
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(postedBody()).toEqual({
        email: 'client@kit.local',
        platformRole: null,
        memberships: [{ orgId: acme.id, role: 'member' }],
        sendEmail: true,
      }),
    )
  })

  it('rejects an invalid email without creating a user', async () => {
    renderCard('super_admin')
    await settleOrgs()
    await fillIdentity('a@b', '')
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(en.error, { description: en.errEmailInvalid }),
    )
    expect(fetchMock).not.toHaveBeenCalledWith(
      '/api/admin/users',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('reports a create failure and keeps the draft', async () => {
    renderCard('super_admin')
    fetchMock.mockImplementation(
      createApiDispatcher()
        .on('GET', '/api/me', () => createMe({ platformRole: 'super_admin' }))
        .on('GET', '/api/orgs', () => ({ orgs: [acme] }))
        .on('POST', '/api/admin/users', () => {
          throw new Error('create failed')
        }).fetch,
    )
    await settleOrgs()
    await fillIdentity()
    await choose(en.adminUserPlane, en.adminUserPlaneStaff)
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(en.error, { description: 'create failed' }),
    )
    expect(screen.getByLabelText(en.email)).toHaveValue('ada@kit.local')
    expect(screen.getByRole('combobox', { name: en.adminUserPlane })).toHaveTextContent(
      en.adminUserPlaneStaff,
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('clears the draft after a successful create', async () => {
    renderCard('super_admin')
    await settleOrgs()
    await fillIdentity()
    await choose(en.adminUserPlane, en.adminUserPlaneStaff)
    await choose(en.adminUserOrg, 'Acme (acme)')
    await userEvent.click(screen.getByRole('checkbox', { name: en.adminUserSendEmail }))
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(en.adminUserCreated))
    expect(screen.getByLabelText(en.email)).toHaveValue('')
    expect(screen.getByLabelText(en.adminUserName)).toHaveValue('')
    expect(screen.queryByLabelText(en.inviteRole)).toBeNull()
    expect(screen.getByRole('checkbox', { name: en.adminUserSendEmail })).not.toBeChecked()

    await userEvent.type(screen.getByLabelText(en.email), 'next@kit.local')
    await userEvent.click(screen.getByRole('button', { name: en.adminUserSubmit }))
    await waitFor(() => expect(postedBodies()).toHaveLength(2))
    expect(postedBody()).toEqual({
      email: 'next@kit.local',
      platformRole: null,
      sendEmail: false,
    })
  })
})
