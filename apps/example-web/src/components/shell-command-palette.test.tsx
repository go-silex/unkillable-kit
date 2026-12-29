import { onlineManager, type QueryClient } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import * as api from '../lib/api'
import { apiFetch, HttpError } from '../lib/api'
import { meQueryKey, useMe } from '../lib/auth'
import type { HealthResponse } from '../lib/health'
import { configureImpersonation } from '../lib/impersonation'
import type { NotesResponse } from '../lib/notes'
import { useCreateNote, useDeleteNote } from '../lib/notes'
import { createAppQueryClient } from '../lib/query-client'
import { fr } from '../messages/fr'
import { routeTree } from '../routeTree'
import { createMe, createNote } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'
import { ShellCommandPalette } from './shell-command-palette'

vi.mock(import('../lib/api'), async (importOriginal) => ({
  ...(await importOriginal()),
  apiFetch: vi.fn(),
}))

const privateNotes = {
  notes: [createNote({ id: 'a', title: 'Private note', body: 'body' })],
} satisfies NotesResponse

afterEach(() => onlineManager.setOnline(true))

function SessionAwarePalette() {
  const me = useMe()
  return me.isError ? (
    <p>Session error</p>
  ) : (
    <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />
  )
}

function MutationButtons() {
  const create = useCreateNote()
  const remove = useDeleteNote()
  return (
    <>
      <button type="button" onClick={() => create.mutate({ title: 'New', body: 'body' })}>
        Create
      </button>
      <button type="button" onClick={() => remove.mutate('old')}>
        Delete
      </button>
    </>
  )
}

async function startWarmCheck(queryClient: QueryClient) {
  renderWithAppProviders(
    <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />,
    { queryClient },
  )
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: 'private' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  fireEvent.change(input, { target: { value: 'note' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  return input
}

it('rechecks the session before using warm notes and does not expose a changed principal’s notes', async () => {
  vi.useFakeTimers()
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/me') return createMe({ subject: 'another-user' })
    if (path === '/api/notes')
      return {
        notes: [createNote({ id: 'old', title: 'Private old', body: 'body' })],
      } satisfies NotesResponse
    throw new Error(`Unexpected request: ${path}`)
  })
  renderWithAppProviders(
    <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />,
    { queryClient },
  )
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: 'private' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(screen.getByRole('option', { name: 'Private old' })).toBeInTheDocument()
  fireEvent.change(input, { target: { value: 'old' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/me')).toHaveLength(1)
  expect(screen.queryByRole('option', { name: 'Private old' })).not.toBeInTheDocument()
})

it('keeps the session and query after a transient warm check failure and retries', async () => {
  vi.useFakeTimers()
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  let checks = 0
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/notes') return privateNotes
    if (++checks === 1) throw new HttpError(503)
    return createMe()
  })
  renderWithAppProviders(<SessionAwarePalette />, { queryClient })
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: 'private' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  fireEvent.change(input, { target: { value: 'note' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(queryClient.getQueryState(meQueryKey)?.status).toBe('success')
  expect(screen.queryByText('Session error')).not.toBeInTheDocument()
  expect(input).toHaveValue('note')
  expect(screen.getByRole('status')).toHaveTextContent(fr.loadFailed)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: fr.retry })))
  expect(screen.getByRole('option', { name: 'Private note' })).toBeInTheDocument()
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/notes')).toHaveLength(1)
})

it.each(['supersede', 'escape'] as const)(
  'aborts a warm check on %s without changing the session',
  async (action) => {
    vi.useFakeTimers()
    const queryClient = createAppQueryClient()
    queryClient.setQueryData(meQueryKey, createMe())
    let checkSignal: AbortSignal | undefined
    vi.mocked(apiFetch).mockImplementation((path, options) => {
      if (path === '/api/notes') return Promise.resolve(privateNotes)
      checkSignal = options?.signal ?? undefined
      return new Promise(() => {})
    })
    const input = await startWarmCheck(queryClient)
    expect(checkSignal?.aborted).toBe(false)
    if (action === 'escape') fireEvent.keyDown(input, { key: 'Escape' })
    else fireEvent.change(input, { target: { value: 'other' } })
    expect(checkSignal?.aborted).toBe(true)
    expect(queryClient.getQueryState(meQueryKey)?.status).toBe('success')
  },
)

it('does not cancel a concurrent shared session read during a warm check', async () => {
  vi.useFakeTimers()
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  let sharedSignal: AbortSignal | undefined
  void queryClient
    .fetchQuery({
      queryKey: meQueryKey,
      queryFn: ({ signal }) => {
        sharedSignal = signal
        return new Promise(() => {})
      },
    })
    .catch(() => {})
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    path === '/api/me' ? createMe() : privateNotes,
  )
  await startWarmCheck(queryClient)
  expect(screen.getByRole('option', { name: 'Private note' })).toBeInTheDocument()
  expect(sharedSignal?.aborted).toBe(false)
})

it('rejects warm notes when the current principal changes during the check', async () => {
  vi.useFakeTimers()
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  let finishCheck!: (value: unknown) => void
  vi.mocked(apiFetch).mockImplementation((path) => {
    if (path === '/api/notes') return Promise.resolve(privateNotes)
    return new Promise((resolve) => {
      finishCheck = resolve
    })
  })
  await startWarmCheck(queryClient)
  queryClient.setQueryData(meQueryKey, createMe({ subject: 'another-user' }))
  await act(async () => finishCheck(createMe()))
  expect(screen.queryByRole('option', { name: 'Private note' })).not.toBeInTheDocument()
  expect(queryClient.getQueryData(meQueryKey)).toBeUndefined()
})

it('offers retry on the first offline search', async () => {
  vi.useFakeTimers()
  onlineManager.setOnline(false)
  vi.mocked(apiFetch)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      notes: [createNote({ id: 'a', title: 'Online note', body: 'body' })],
    } satisfies NotesResponse)
  renderWithAppProviders(<ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'note' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(screen.getByRole('button', { name: fr.retry })).toBeInTheDocument()
  onlineManager.setOnline(true)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: fr.retry })))
  expect(screen.getByRole('option', { name: 'Online note' })).toBeInTheDocument()
})

it.each(['Create', 'Delete'] as const)(
  'does not reuse a pre-mutation download that finishes after %s',
  async (action) => {
    vi.useFakeTimers()
    let finishOld!: (value: unknown) => void
    let notesRequests = 0
    vi.mocked(apiFetch).mockImplementation((path, options) => {
      if (options?.method) return Promise.resolve({})
      if (path === '/api/notes') {
        notesRequests++
        if (notesRequests === 1)
          return new Promise((resolve) => {
            finishOld = resolve
          })
        return Promise.resolve({
          notes: [createNote({ id: 'new', title: 'Fresh note', body: 'body' })],
        } satisfies NotesResponse)
      }
      throw new Error(`Unexpected request: ${path}`)
    })
    const queryClient = createTestQueryClient()
    renderWithAppProviders(
      <>
        <MutationButtons />
        <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />
      </>,
      { queryClient },
    )
    fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'note' } })
    await act(() => vi.advanceTimersByTimeAsync(200))
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: action, hidden: true })),
    )
    await act(async () =>
      finishOld({
        notes: [createNote({ id: 'old', title: 'Stale note', body: 'body' })],
      } satisfies NotesResponse),
    )
    fireEvent.change(input, { target: { value: 'fresh' } })
    await act(() => vi.advanceTimersByTimeAsync(200))
    expect(screen.getByRole('option', { name: 'Fresh note' })).toBeInTheDocument()
    expect(notesRequests).toBe(2)
  },
)

it('registers navigation and cancelable notes search, and passes the result href to routing', async () => {
  vi.useFakeTimers()
  vi.mocked(apiFetch).mockResolvedValueOnce({
    notes: [
      createNote({ id: 'a', title: 'Project kickoff', body: 'Agenda for the next meeting' }),
      createNote({ id: 'b', title: 'Project kickoff', body: 'Something else', createdAt: 2 }),
    ],
  } satisfies NotesResponse)
  const navigate = vi.fn()
  renderWithAppProviders(<ShellCommandPalette mode="app" delegated={false} onNavigate={navigate} />)
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  expect(screen.getByRole('option', { name: fr.navAppHome })).toHaveAttribute('href', '/app')
  const input = screen.getByRole('combobox', { name: fr.palettePlaceholder })
  fireEvent.change(input, { target: { value: 'Agenda' } })
  expect(apiFetch).not.toHaveBeenCalled()
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith('/api/notes', {
    signal: expect.any(AbortSignal),
  })
  const match = screen.getByRole('option', { name: 'Project kickoff' })
  const href = match.getAttribute('href')
  expect(href).toMatch(/^\/app\/notes\?noteId=%22a%22&reveal=[a-f0-9-]+$/)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(navigate).toHaveBeenCalledExactlyOnceWith(href)
  await act(() => vi.advanceTimersByTimeAsync(32))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('reveals the same note again after filtering it out without leaving Notes', async () => {
  const me = createMe()
  const notes = [
    createNote({ id: 'a', title: 'Project kickoff', body: 'Agenda' }),
    createNote({ id: 'b', title: 'Other record', body: 'Other body', createdAt: 2 }),
  ]
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/me') return me
    if (path === '/api/notes') return { notes } satisfies NotesResponse
    throw new Error(`Unexpected request: ${path}`)
  })
  const queryClient = createTestQueryClient()
  const router = createTestRouter(routeTree, '/app/notes', queryClient)
  const navigate = vi.spyOn(router, 'navigate')
  renderWithAppProviders(<RouterProvider router={router} />, { queryClient })

  async function selectNote() {
    fireEvent.click(await screen.findByRole('button', { name: fr.paletteTitle }))
    fireEvent.change(screen.getByRole('combobox', { name: fr.palettePlaceholder }), {
      target: { value: 'kickoff' },
    })
    fireEvent.click(await screen.findByRole('option', { name: 'Project kickoff' }))
  }

  await selectNote()
  await screen.findByRole('row', { name: /Project kickoff/, current: true })
  const initialHref = router.state.location.href
  fireEvent.change(screen.getByRole('textbox', { name: fr.tableSearch }), {
    target: { value: 'Other record' },
  })
  expect(screen.queryByRole('row', { name: /Project kickoff/ })).not.toBeInTheDocument()
  expect(screen.getByRole('row', { name: /Other record/ })).toBeInTheDocument()

  await selectNote()
  expect(await screen.findByRole('row', { name: /Project kickoff/ })).toHaveAttribute(
    'aria-current',
    'true',
  )
  expect(router.state.location.pathname).toBe('/app/notes')
  expect(router.state.location.href).not.toBe(initialHref)
  expect(screen.getByRole('textbox', { name: fr.tableSearch })).toHaveValue('')
  expect(navigate).toHaveBeenCalledWith({
    href: expect.stringContaining('/app/notes?noteId='),
    resetScroll: false,
  })

  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  fireEvent.click(screen.getByRole('option', { name: fr.navNotes }))
  expect(navigate).toHaveBeenCalledWith({ href: '/app/notes', resetScroll: true })
  await screen.findByRole('row', { name: /Project kickoff/, current: false })
})

it('reuses notes while open, then refreshes after invalidation and reopening', async () => {
  vi.useFakeTimers()
  const responses = [
    {
      notes: [createNote({ id: 'a', title: 'First note', body: 'Agenda' })],
    } satisfies NotesResponse,
    {
      notes: [createNote({ id: 'b', title: 'Updated note', body: 'Agenda', createdAt: 2 })],
    } satisfies NotesResponse,
    {
      notes: [createNote({ id: 'c', title: 'Reopened note', body: 'Agenda', createdAt: 3 })],
    } satisfies NotesResponse,
  ]
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    path === '/api/me' ? createMe() : responses.shift(),
  )
  const queryClient = createTestQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  renderWithAppProviders(
    <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />,
    { queryClient },
  )
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  let input = screen.getByRole('combobox', { name: fr.palettePlaceholder })

  async function search(value: string) {
    fireEvent.change(input, { target: { value } })
    await act(() => vi.advanceTimersByTimeAsync(200))
  }

  await search('agenda')
  const firstHref = screen.getByRole('option', { name: 'First note' }).getAttribute('href')
  await search('first')
  expect(screen.getByRole('option', { name: 'First note' }).getAttribute('href')).not.toBe(
    firstHref,
  )
  await search('agenda')
  expect(screen.getByRole('option', { name: 'First note' })).toBeInTheDocument()
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/notes')).toHaveLength(1)
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/me')).toHaveLength(2)

  await act(() => queryClient.invalidateQueries({ queryKey: ['notes'] }))
  await search('updated')
  expect(screen.getByRole('option', { name: 'Updated note' })).toBeInTheDocument()
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/notes')).toHaveLength(2)

  fireEvent.keyDown(input, { key: 'Escape' })
  await act(() => vi.advanceTimersByTimeAsync(32))
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  input = screen.getByRole('combobox', { name: fr.palettePlaceholder })
  await search('agenda')
  expect(screen.getByRole('option', { name: 'Reopened note' })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Updated note' })).not.toBeInTheDocument()
  expect(vi.mocked(apiFetch).mock.calls.filter(([path]) => path === '/api/notes')).toHaveLength(3)
})

it('cancels obsolete downloads and retries a failed search', async () => {
  vi.useFakeTimers()
  let cancelledSignal: AbortSignal | undefined
  vi.mocked(apiFetch)
    .mockImplementationOnce((_path, options) => {
      cancelledSignal = options?.signal ?? undefined
      return new Promise(() => {})
    })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({
      notes: [createNote({ id: 'a', title: 'Recovered', body: 'second' })],
    } satisfies NotesResponse)
  renderWithAppProviders(<ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  const input = screen.getByRole('combobox', { name: fr.palettePlaceholder })
  fireEvent.change(input, { target: { value: 'first' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  fireEvent.change(input, { target: { value: 'second' } })
  expect(cancelledSignal?.aborted).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(screen.getByRole('status')).toHaveTextContent(fr.loadFailed)
  await act(async () => fireEvent.click(screen.getByRole('button', { name: fr.retry })))
  expect(screen.getByRole('option', { name: 'Recovered' })).toBeInTheDocument()
  expect(apiFetch).toHaveBeenCalledTimes(3)
})

it('does not register notes in the delegated shell', async () => {
  vi.useFakeTimers()
  renderWithAppProviders(<ShellCommandPalette mode="app" delegated onNavigate={vi.fn()} />)
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
  expect(screen.getByRole('option', { name: fr.navTasks })).toHaveAttribute('href', '/app/tasks')
  expect(screen.queryByRole('option', { name: fr.navNotes })).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'notes' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(apiFetch).not.toHaveBeenCalled()
})

it('clears the cached principal on a protected notes search 401', async () => {
  vi.useFakeTimers()
  vi.mocked(apiFetch).mockRejectedValueOnce(new HttpError(401))
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(meQueryKey, { subject: 'signed-in-user' })
  renderWithAppProviders(
    <ShellCommandPalette mode="app" delegated={false} onNavigate={vi.fn()} />,
    { queryClient },
  )
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'note' } })
  await act(() => vi.advanceTimersByTimeAsync(200))
  expect(queryClient.getQueryData(meQueryKey)).toBeUndefined()
  expect(screen.getByRole('status')).toHaveTextContent(fr.loadFailed)
})

it('goes to login after a confirmed warm 401 despite cancellation and later 503s', async () => {
  const queryClient = createAppQueryClient()
  queryClient.setQueryData(meQueryKey, createMe())
  const router = createTestRouter(routeTree, '/app/notes', queryClient)
  let identityReads = 0
  vi.mocked(apiFetch).mockImplementation(async (path) => {
    if (path === '/api/me') throw new HttpError(++identityReads === 1 ? 401 : 503)
    if (path === '/api/notes') return privateNotes
    if (path === '/health') return { ok: true, requestId: 'r' } satisfies HealthResponse
    throw new Error(`Unexpected request: ${path}`)
  })
  configureImpersonation(queryClient, () => router.invalidate())
  await router.load()
  renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
  await screen.findByRole('row', { name: /Private note/ })
  fireEvent.click(screen.getByRole('button', { name: fr.paletteTitle }))
  const input = screen.getByRole('combobox')
  fireEvent.change(input, { target: { value: 'private' } })
  await screen.findByRole('option', { name: 'Private note' })
  const recordLoss = api.recordIdentityLoss
  const lossSpy = vi.spyOn(api, 'recordIdentityLoss').mockImplementation((error) => {
    recordLoss(error)
    fireEvent.keyDown(input, { key: 'Escape' })
  })
  fireEvent.change(input, { target: { value: 'note' } })
  await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
  expect(lossSpy).toHaveBeenCalledOnce()
  lossSpy.mockRestore()
  expect(queryClient.getQueryData(meQueryKey)).toBeUndefined()
  expect(queryClient.getQueriesData({ queryKey: ['notes'] })).toEqual([])
  expect(screen.queryByText('Private note')).not.toBeInTheDocument()
})
