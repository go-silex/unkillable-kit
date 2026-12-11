import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import { renderWithAppProviders } from '../test/render'
import { RepresentationJournal } from './representation-journal'

vi.mock('../lib/api', () => ({ apiFetch: vi.fn() }))
afterEach(() => vi.resetAllMocks())

it('loads account journal pages without organization scope', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    path.includes('cursor=next')
      ? ({
          items: [{ actorName: 'Second Actor', startedAt: 2000 }],
          nextCursor: null,
          requestId: 'r',
        } as never)
      : ({
          items: [{ actorName: 'First Actor', startedAt: 1000 }],
          nextCursor: 'next',
          requestId: 'r',
        } as never),
  )
  renderWithAppProviders(<RepresentationJournal />)
  expect(await screen.findByText(/First Actor/)).toBeTruthy()
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/me/representation-journal?limit=20',
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  )
  fireEvent.click(screen.getByRole('button', { name: /suivant|next/i }))
  expect(await screen.findByText(/Second Actor/)).toBeTruthy()
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/me/representation-journal?limit=20&cursor=next',
    expect.anything(),
  )
  fireEvent.click(screen.getByRole('button', { name: /précédent|previous/i }))
  await waitFor(() => expect(screen.getByText(/First Actor/)).toBeTruthy())
})
