import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import { switchImpersonation } from '../lib/impersonation'
import { renderWithAppProviders } from '../test/render'
import { OrganizationRepresentationCard } from './organization-representation-card'

vi.mock('@tanstack/react-router', async () => ({
  ...(await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')),
  useNavigate: () => vi.fn(),
}))
vi.mock('../lib/api', () => ({ apiFetch: vi.fn(), apiErrorToMessage: () => 'error' }))
vi.mock('../lib/impersonation', () => ({ switchImpersonation: vi.fn() }))

afterEach(() => vi.resetAllMocks())

it('requires explicit confirmation of the app, organization, subject and read-only mode', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path.includes('/eligibility'))
      return { subjects: [{ id: 'subject-1', name: 'Subject One' }], requestId: 'r' } as never
    if (path.endsWith('/confirm')) return { confirmationId: 'confirmation-1' } as never
    throw new Error(`Unexpected ${path}`)
  })
  renderWithAppProviders(
    <OrganizationRepresentationCard orgId="org-1" orgName="Example Organization" />,
  )
  fireEvent.click(await screen.findByRole('button', { name: /représenter|impersonate/i }))
  expect(screen.getByText('Example App', { exact: false })).toBeTruthy()
  expect(screen.getByText('Example Organization', { exact: false })).toBeTruthy()
  expect(screen.getByText('Subject One', { exact: false })).toBeTruthy()
  expect(screen.getByText(/mode.*lecture|mode.*read/i)).toBeTruthy()
  expect(apiFetch).toHaveBeenCalledTimes(1)
  fireEvent.click(
    screen.getByRole('button', { name: /confirmer et représenter|confirm and represent/i }),
  )
  const selection = { organizationId: 'org-1', subjectUserId: 'subject-1', mode: 'read' }
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith(
      '/api/organization-representation/confirm',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(selection) }),
    ),
  )
  await waitFor(() =>
    expect(switchImpersonation).toHaveBeenCalledWith(
      'start',
      { ...selection, confirmationId: 'confirmation-1' },
      { organizationId: 'org-1', subject: { id: 'subject-1', name: 'Subject One' } },
    ),
  )
})

it('does not expose an entry when eligibility supplies no candidates', async () => {
  vi.mocked(apiFetch).mockResolvedValue({ subjects: [], requestId: 'r' } as never)
  const view = renderWithAppProviders(
    <OrganizationRepresentationCard orgId="org-1" orgName="Example Organization" />,
  )
  await waitFor(() => expect(apiFetch).toHaveBeenCalled())
  expect(view.queryByRole('button')).toBeNull()
})
