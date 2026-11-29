import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

vi.hoisted(() => vi.stubEnv('VITE_API_URL', ''))

const frenchTitle = 'Notes illustrées'
const frenchQueryKey = ['changelog', 'fr']
const alertText = 'Chargement impossible'

function frenchRelease(title = frenchTitle) {
  return Response.json({
    locale: 'fr',
    releases: [
      {
        id: 'kit-media',
        anchor: 'v1-4-0',
        version: '1.4.0',
        date: '2026-09-24',
        latest: true,
        title,
        items: [],
        media: [],
      },
    ],
  })
}

it('keeps releases hidden when a retry after a 403 returns 500', async () => {
  const client = createTestQueryClient()
  const fetch = vi
    .fn()
    .mockImplementationOnce(async () => frenchRelease())
    .mockImplementationOnce(async () => new Response(null, { status: 403 }))
    .mockImplementationOnce(async () => new Response(null, { status: 500 }))
    .mockImplementationOnce(async () => frenchRelease('Notes actualisées'))
  vi.stubGlobal('fetch', fetch)
  renderWithAppProviders(<ChangelogPage />, { queryClient: client })
  expect(await screen.findByRole('region', { name: frenchTitle })).toBeVisible()

  await act(async () => client.invalidateQueries({ queryKey: frenchQueryKey }))
  expect(await screen.findByRole('alert')).toHaveTextContent(alertText)
  expect(screen.queryByRole('region', { name: frenchTitle })).not.toBeInTheDocument()

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Réessayer' }))
  await waitFor(() =>
    expect(client.getQueryState(frenchQueryKey)?.error).toMatchObject({ status: 500 }),
  )
  expect(screen.getByRole('alert')).toHaveTextContent(alertText)
  expect(screen.queryByRole('region', { name: frenchTitle })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Réessayer' }))
  expect(await screen.findByRole('region', { name: 'Notes actualisées' })).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
