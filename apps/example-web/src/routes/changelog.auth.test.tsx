import { QueryCache, QueryClient } from '@tanstack/react-query'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { onSessionUnauthorized } from '../lib/auth'
import { useLocale } from '../lib/locale'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

vi.hoisted(() => vi.stubEnv('VITE_API_URL', ''))

const frenchTitle = 'Notes illustrées'
const frenchQueryKey = ['changelog', 'fr']
const localeEnPath = '/api/changelog?locale=en'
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

function PageWithLocaleSwitch() {
  const { setLocale } = useLocale()
  return (
    <>
      <button type="button" onClick={() => setLocale('en')}>
        English
      </button>
      <ChangelogPage />
    </>
  )
}

it('keeps denied releases hidden through a failed retry and only shows a fresh success', async () => {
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

it('hides previous-language data when an uncached locale returns 401 and clears the cache', async () => {
  const client = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => onSessionUnauthorized(client, error, query.queryKey),
    }),
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  let denyEnglish!: (response: Response) => void
  const english = new Promise<Response>((resolve) => {
    denyEnglish = resolve
  })
  const fetch = vi
    .fn()
    .mockImplementationOnce(async () => frenchRelease())
    .mockReturnValueOnce(english)
    .mockImplementation(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', fetch)
  const { unmount } = renderWithAppProviders(<PageWithLocaleSwitch />, { queryClient: client })

  try {
    expect(await screen.findByRole('region', { name: frenchTitle })).toBeVisible()
    await userEvent.setup().click(screen.getByRole('button', { name: 'English' }))
    expect(fetch).toHaveBeenCalledWith(localeEnPath, expect.anything())
    expect(screen.getByRole('region', { name: frenchTitle })).toBeVisible()

    await act(async () => {
      denyEnglish(new Response(null, { status: 401 }))
    })
    expect(client.getQueryData(frenchQueryKey)).toBeUndefined()
    expect(screen.queryByRole('region', { name: frenchTitle })).not.toBeInTheDocument()
  } finally {
    unmount()
    client.clear()
  }
})

it('does not restore the previous-locale placeholder while retrying an uncached 403', async () => {
  const client = createTestQueryClient()
  const fetch = vi
    .fn()
    .mockImplementationOnce(async () => frenchRelease())
    .mockImplementationOnce(async () => new Response(null, { status: 403 }))
    .mockImplementation(() => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', fetch)
  renderWithAppProviders(<PageWithLocaleSwitch />, { queryClient: client })
  expect(await screen.findByRole('region', { name: frenchTitle })).toBeVisible()

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'English' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load')
  expect(screen.queryByRole('region', { name: frenchTitle })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(await screen.findByRole('status')).toHaveTextContent('Loading')
  expect(screen.queryByRole('region', { name: frenchTitle })).not.toBeInTheDocument()
})
