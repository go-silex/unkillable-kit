import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import { useOrgContext } from '../lib/org-context'
import { en } from '../messages/en'
import { createApiDispatcher } from '../test/api-mock'
import { createMe, createMeOrg } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { type StageRow, TasksPage } from './tasks'
import type { CommentRow } from './tasks-comments-panel'
import type { TaskRow } from './tasks-list'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

const rows: TaskRow[] = ['a', 'b'].map((id) => ({
  id,
  title: `Task ${id}`,
  stageId: 'stage',
  visibility: 'shared',
}))

function OrgSwitch() {
  const { setActiveOrgId } = useOrgContext()
  return (
    <>
      <button type="button" onClick={() => setActiveOrgId('org-b')}>
        Switch organization
      </button>
      <button type="button" onClick={() => setActiveOrgId('org-a')}>
        Return organization
      </button>
    </>
  )
}

function setup(post: () => unknown = () => ({})) {
  const orgs = ['org-a', 'org-b'].map((id) => createMeOrg({ id, name: id, slug: id }))
  const queryClient = createTestQueryClient()
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/tasks', () => ({ tasks: rows }) satisfies { tasks: TaskRow[] })
      .on('GET', '/api/tasks/stages', () => ({ stages: [] }) satisfies { stages: StageRow[] })
      .on(
        'GET',
        /^\/api\/tasks\/[ab]\/comments$/,
        () => ({ comments: [] }) satisfies { comments: CommentRow[] },
      )
      .on('POST', /^\/api\/tasks\/[ab]\/comments$/, post).fetch,
  )
  const view = renderWithAppProviders(
    <>
      <OrgSwitch />
      <TasksPage />
    </>,
    {
      me: createMe({ orgs }),
      queryClient,
    },
  )
  return { ...view, queryClient, user: userEvent.setup() }
}

function commentBox() {
  return screen.getByLabelText(en.taskCommentPlaceholder)
}

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

it.each(['pointer', 'keyboard'] as const)(
  'keeps task drafts separate when switching by %s',
  async (method) => {
    const { user } = setup()
    await user.click(await screen.findByText('Task a'))
    fireEvent.change(commentBox(), { target: { value: 'draft a' } })
    if (method === 'pointer') await user.click(screen.getByText('Task b').closest('tr')!)
    else {
      screen.getByRole('button', { name: 'Task b' }).focus()
      await user.keyboard('{Enter}')
    }
    expect(commentBox()).toHaveValue('')
    fireEvent.change(commentBox(), { target: { value: 'draft b' } })
    await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/tasks/b/comments', {
        method: 'POST',
        headers: { 'X-Org-Id': 'org-a' },
        body: JSON.stringify({ body: 'draft b', visibility: 'shared' }),
      }),
    )
    await user.click(screen.getByText('Task a'))
    expect(commentBox()).toHaveValue('draft a')
  },
)

it('updates stage labels without losing the selected task draft', async () => {
  const { user, queryClient } = setup()
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(commentBox(), { target: { value: 'draft a' } })

  act(() => {
    queryClient.setQueryData(['task-stages', 'org-a', { 'X-Org-Id': 'org-a' }], {
      stages: [{ id: 'stage', label: 'In progress', boardKey: 'board', isTerminal: false }],
    } satisfies { stages: StageRow[] })
  })

  expect(await screen.findAllByText('In progress')).toHaveLength(2)
  expect(screen.getByText('Task a').closest('tr')).toHaveAttribute('aria-current', 'true')
  expect(commentBox()).toHaveValue('draft a')
})

it('separates drafts for the same task across organizations', async () => {
  const { user } = setup()
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(commentBox(), { target: { value: 'org a draft' } })
  await user.click(screen.getByRole('button', { name: 'Switch organization' }))
  await user.click(await screen.findByText('Task a'))
  expect(commentBox()).toHaveValue('')
  fireEvent.change(commentBox(), { target: { value: 'org b draft' } })
  await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/tasks/a/comments', {
      method: 'POST',
      headers: { 'X-Org-Id': 'org-b' },
      body: JSON.stringify({ body: 'org b draft', visibility: 'shared' }),
    }),
  )
})

it('refreshes only the submitted target and preserves a draft written after switching', async () => {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  const { user, queryClient } = setup(() => promise)
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(commentBox(), { target: { value: 'draft a' } })
  await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
  await user.click(screen.getByText('Task b'))
  fireEvent.change(commentBox(), { target: { value: 'draft b' } })
  await act(async () => {
    resolve({})
  })
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['task-comments', 'org-a', 'a', { 'X-Org-Id': 'org-a' }],
      exact: true,
    }),
  )
  expect(commentBox()).toHaveValue('draft b')
  await user.click(screen.getByText('Task a'))
  await waitFor(() => expect(commentBox()).toHaveValue(''))
})

it('does not open a reused task id when switching organizations and back', async () => {
  const { user } = setup()
  await screen.findByText('Task a')
  await user.click(screen.getByRole('button', { name: 'Switch organization' }))
  await screen.findByText('Task a')
  await user.click(screen.getByRole('button', { name: 'Return organization' }))
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(commentBox(), { target: { value: 'org a draft' } })
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/tasks/a/comments', {
      headers: { 'X-Org-Id': 'org-a' },
    }),
  )
  vi.mocked(apiFetch).mockClear()

  await user.click(screen.getByRole('button', { name: 'Switch organization' }))
  expect(await screen.findByText(en.taskSelectForComments)).toBeInTheDocument()
  expect(screen.queryByLabelText(en.taskCommentPlaceholder)).toBeNull()
  expect(screen.getByText('Task a').closest('tr')).not.toHaveAttribute('aria-current', 'true')
  expect(
    vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).includes('/comments')),
  ).toEqual([])

  await user.click(screen.getByText('Task b'))
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/tasks/b/comments', {
      headers: { 'X-Org-Id': 'org-b' },
    }),
  )
  expect(apiFetch).not.toHaveBeenCalledWith('/api/tasks/a/comments', {
    headers: { 'X-Org-Id': 'org-b' },
  })
  vi.mocked(apiFetch).mockClear()

  await user.click(screen.getByRole('button', { name: 'Return organization' }))
  expect(await screen.findByText(en.taskSelectForComments)).toBeInTheDocument()
  expect(screen.queryByLabelText(en.taskCommentPlaceholder)).toBeNull()
  expect(screen.getByText('Task a').closest('tr')).not.toHaveAttribute('aria-current', 'true')
  expect(screen.getByText('Task b').closest('tr')).not.toHaveAttribute('aria-current', 'true')
  expect(
    vi.mocked(apiFetch).mock.calls.filter(([path]) => String(path).includes('/comments')),
  ).toEqual([])

  await user.click(screen.getByText('Task a'))
  expect(commentBox()).toHaveValue('org a draft')
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/tasks/a/comments', {
      headers: { 'X-Org-Id': 'org-a' },
    }),
  )
  expect(apiFetch).not.toHaveBeenCalledWith('/api/tasks/b/comments', expect.anything())
})

it('keeps a submitted comment pending across organization switches', async () => {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => {
    resolve = done
  })
  const { user, queryClient } = setup(() => promise)
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(commentBox(), { target: { value: 'draft a' } })
  await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
  await waitFor(() =>
    expect(apiFetch).toHaveBeenCalledWith('/api/tasks/a/comments', {
      method: 'POST',
      headers: { 'X-Org-Id': 'org-a' },
      body: JSON.stringify({ body: 'draft a', visibility: 'shared' }),
    }),
  )
  await user.click(screen.getByText('Task b'))
  fireEvent.change(commentBox(), { target: { value: 'draft b' } })

  await user.click(screen.getByRole('button', { name: 'Switch organization' }))
  await screen.findByText('Task a')
  await user.click(screen.getByRole('button', { name: 'Return organization' }))
  await user.click(await screen.findByText('Task a'))
  expect(commentBox()).toHaveValue('draft a')
  expect(screen.getByRole('button', { name: en.taskCommentAdd })).toBeDisabled()
  await user.click(screen.getByText('Task b'))
  expect(commentBox()).toHaveValue('draft b')
  expect(screen.getByRole('button', { name: en.taskCommentAdd })).toBeEnabled()
  expect(
    vi.mocked(apiFetch).mock.calls.filter(([path, init]) => {
      return String(path).includes('/comments') && init?.method === 'POST'
    }),
  ).toHaveLength(1)

  await act(async () => {
    resolve({})
  })
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['task-comments', 'org-a', 'a', { 'X-Org-Id': 'org-a' }],
      exact: true,
    }),
  )
  await user.click(screen.getByText('Task a'))
  await waitFor(() => expect(commentBox()).toHaveValue(''))
  await user.click(screen.getByText('Task b'))
  expect(commentBox()).toHaveValue('draft b')
})
