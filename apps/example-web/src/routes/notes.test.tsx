import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import type { NotesResponse } from '../lib/notes'
import { en } from '../messages/en'
import { createApiDispatcher } from '../test/api-mock'
import { createNote } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { NotesPage } from './notes'

vi.mock('@tanstack/react-router', async () => ({
  ...(await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router')),
  useSearch: () => ({}),
}))
vi.mock('../lib/api', async () => ({
  ...(await vi.importActual<typeof import('../lib/api')>('../lib/api')),
  apiFetch: vi.fn(),
}))

const onlyNote = createNote({ title: 'Only note' })

beforeEach(() => localStorage.setItem('kit.locale', 'en'))

it('hides the new create action when a refresh empties the list under confirmation', async () => {
  const user = userEvent.setup()
  const queryClient = createTestQueryClient()
  let empty = false
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher().on(
      'GET',
      '/api/notes',
      () =>
        ({
          notes: empty ? [] : [onlyNote],
        }) satisfies NotesResponse,
    ).fetch,
  )
  renderWithAppProviders(<NotesPage />, { queryClient })
  const row = await screen.findByRole('row', { name: /Only note/ })
  const status = screen.getByRole('status', { name: en.notes })
  await user.click(within(row).getByRole('button', { name: en.delete }))
  const dialog = screen.getByRole('alertdialog')

  empty = true
  await queryClient.invalidateQueries({ queryKey: ['notes'] })
  await waitFor(() => expect(status).toHaveTextContent(en.empty))
  expect(screen.getByRole('alertdialog')).toBe(dialog)
  expect(screen.getByRole('status', { name: en.notes })).toBe(status)
  expect(screen.queryByRole('button', { name: en.createNote })).not.toBeInTheDocument()

  await user.click(within(dialog).getByRole('button', { name: en.cancel }))
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: en.createNote })).toHaveLength(2),
  )
})

it('returns focus to the create control after deleting the last note', async () => {
  const user = userEvent.setup()
  let deleted = false
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on(
        'GET',
        '/api/notes',
        () =>
          ({
            notes: deleted ? [] : [onlyNote],
          }) satisfies NotesResponse,
      )
      .on('DELETE', '/api/notes/n1', () => {
        deleted = true
        return {}
      }).fetch,
  )
  renderWithAppProviders(<NotesPage />)
  await screen.findByText('Only note')
  const create = screen.getByRole('button', { name: en.createNote })
  const status = screen.getByRole('status', { name: en.notes })
  const row = screen.getByRole('row', { name: /Only note/ })
  await user.click(within(row).getByRole('button', { name: en.delete }))
  expect(status).toHaveAttribute('aria-live', 'polite')
  expect(status.closest('[aria-hidden="true"]')).toBeNull()
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(screen.queryByRole('row', { name: /Only note/ })).not.toBeInTheDocument()
  expect(create).toHaveFocus()
  expect(screen.getByRole('status', { name: en.notes })).toBe(status)
  expect(status).toHaveAttribute('aria-live', 'polite')
  expect(status).toHaveTextContent(en.empty)
})

it('returns focus to the same delete button on cancel', async () => {
  const user = userEvent.setup()
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher().on(
      'GET',
      '/api/notes',
      () =>
        ({
          notes: [createNote({ title: 'First note' })],
        }) satisfies NotesResponse,
    ).fetch,
  )
  renderWithAppProviders(<NotesPage />)
  const row = await screen.findByRole('row', { name: /First note/ })
  const opener = within(row).getByRole('button', { name: en.delete })
  await user.click(opener)
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.cancel }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(opener).toHaveFocus()
})

it('focuses create, not a surviving row, after deleting the first of several notes', async () => {
  const user = userEvent.setup()
  let deleted = false
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on(
        'GET',
        '/api/notes',
        () =>
          ({
            notes: [
              ...(!deleted ? [createNote({ title: 'First note' })] : []),
              createNote({ id: 'n2', title: 'Second note', createdAt: 2 }),
            ],
          }) satisfies NotesResponse,
      )
      .on('DELETE', '/api/notes/n1', () => {
        deleted = true
        return {}
      }).fetch,
  )
  renderWithAppProviders(<NotesPage />)
  const first = await screen.findByRole('row', { name: /First note/ })
  const secondButton = within(screen.getByRole('row', { name: /Second note/ })).getByRole(
    'button',
    { name: en.delete },
  )
  const create = screen.getByRole('button', { name: en.createNote })
  await user.click(within(first).getByRole('button', { name: en.delete }))
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: en.delete }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(screen.getByRole('row', { name: /Second note/ })).toBeVisible()
  expect(
    within(screen.getByRole('row', { name: /Second note/ })).getByRole('button', {
      name: en.delete,
    }),
  ).toBe(secondButton)
  expect(create).toHaveFocus()
})
