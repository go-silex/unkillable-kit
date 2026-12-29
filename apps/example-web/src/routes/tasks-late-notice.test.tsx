import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { meQueryKey } from '../lib/auth'
import { configureImpersonation } from '../lib/impersonation'
import { createAppQueryClient } from '../lib/query-client'
import { fr } from '../messages/fr'
import { createMe, createMeOrg } from '../test/factories'
import { renderWithAppProviders } from '../test/render'
import { TasksPage } from './tasks'

it('says a task request went through when a late notice withholds its response', async () => {
  let respond!: (response: Response) => void
  const created = new Promise<Response>((resolve) => {
    respond = resolve
  })
  const me = createMe({ orgs: [createMeOrg({ id: 'org-a', name: 'A', slug: 'a' })] })
  let posts = 0
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        posts += 1
        return created
      }
      if (url === '/api/me') return Promise.resolve(Response.json(me))
      if (url.includes('/stages')) return Promise.resolve(Response.json({ stages: [] }))
      return Promise.resolve(Response.json({ tasks: [] }))
    }),
  )
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(meQueryKey, me)
  configureImpersonation(queryClient, async () => {})
  const user = userEvent.setup()
  renderWithAppProviders(<TasksPage />, { me, queryClient })

  await user.click(screen.getByRole('button', { name: fr.taskCreate }))
  const dialog = await screen.findByRole('dialog')
  await user.type(within(dialog).getByLabelText(fr.taskTitle), 'Once')
  await user.click(within(dialog).getByRole('button', { name: fr.save }))
  await waitFor(() => expect(posts).toBe(1))
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'kit.impersonation.notice', newValue: 'late' }),
  )
  respond(Response.json({ id: 'private-task' }, { status: 201 }))

  expect(await within(dialog).findByText(fr.errCompletedSessionChanged)).toBeTruthy()
  expect(document.body.textContent).not.toContain('private-task')
  expect(posts).toBe(1)
  queryClient.clear()
})
