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
import { TasksPage } from './tasks'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

const rows = ['a', 'b'].map((id) => ({
  id,
  title: `Task ${id}`,
  boardKey: 'board',
  stageId: 'stage',
  visibility: 'shared',
  done: false,
  createdAt: 0,
}))

function OrgSwitch() {
  const { setActiveOrgId } = useOrgContext()
  return (
    <button type="button" onClick={() => setActiveOrgId('org-b')}>
      Switch organization
    </button>
  )
}

function setup(post: () => unknown = () => ({})) {
  const orgs = ['org-a', 'org-b'].map((id) => createMeOrg({ id, name: id, slug: id }))
  const queryClient = createTestQueryClient()
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on('GET', '/api/tasks', () => ({ tasks: rows }))
      .on('GET', '/api/tasks/stages', () => ({ stages: [] }))
      .on('GET', /^\/api\/tasks\/[ab]\/comments$/, () => ({ comments: [] }))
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

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockReset()
})

it.each(['pointer', 'keyboard'] as const)(
  'keeps task drafts separate when switching by %s',
  async (method) => {
    const { user } = setup()
    await user.click(await screen.findByText('Task a'))
    fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
      target: { value: 'draft a' },
    })
    if (method === 'pointer') await user.click(screen.getByText('Task b').closest('tr')!)
    else {
      screen.getByRole('button', { name: 'Task b' }).focus()
      await user.keyboard('{Enter}')
    }
    expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
      target: { value: 'draft b' },
    })
    await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/tasks/b/comments', {
        method: 'POST',
        headers: { 'X-Org-Id': 'org-a' },
        body: JSON.stringify({ body: 'draft b', visibility: 'shared' }),
      }),
    )
    await user.click(screen.getByText('Task a'))
    expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe(
      'draft a',
    )
  },
)

it('updates stage labels without losing the selected task draft', async () => {
  const { user, queryClient } = setup()
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
    target: { value: 'draft a' },
  })

  act(() => {
    queryClient.setQueryData(['task-stages', 'org-a', { 'X-Org-Id': 'org-a' }], {
      stages: [{ id: 'stage', label: 'In progress', boardKey: 'board', isTerminal: false }],
    })
  })

  expect(await screen.findAllByText('In progress')).toHaveLength(2)
  expect(screen.getByText('Task a').closest('tr')).toHaveAttribute('aria-current', 'true')
  expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe(
    'draft a',
  )
})

it('separates drafts for the same task across organizations', async () => {
  const { user } = setup()
  await user.click(await screen.findByText('Task a'))
  fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
    target: { value: 'org a draft' },
  })
  await user.click(screen.getByRole('button', { name: 'Switch organization' }))
  await screen.findByText('Task a')
  expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe('')
  fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
    target: { value: 'org b draft' },
  })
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
  fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
    target: { value: 'draft a' },
  })
  await user.click(screen.getByRole('button', { name: en.taskCommentAdd }))
  await user.click(screen.getByText('Task b'))
  fireEvent.change(screen.getByLabelText(en.taskCommentPlaceholder), {
    target: { value: 'draft b' },
  })
  await act(async () => {
    resolve({})
  })
  await waitFor(() =>
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['task-comments', 'org-a', 'a', { 'X-Org-Id': 'org-a' }],
      exact: true,
    }),
  )
  expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe(
    'draft b',
  )
  await user.click(screen.getByText('Task a'))
  await waitFor(() =>
    expect((screen.getByLabelText(en.taskCommentPlaceholder) as HTMLTextAreaElement).value).toBe(
      '',
    ),
  )
})
