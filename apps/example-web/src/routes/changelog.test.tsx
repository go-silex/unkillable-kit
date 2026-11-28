import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { useLocale } from '../lib/locale'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

const apiBase = vi.hoisted(() => {
  const base = 'https://api.example.com/gateway'
  vi.stubEnv('VITE_API_URL', base)
  return base
})

function LocaleButton() {
  const { setLocale } = useLocale()
  return (
    <button type="button" onClick={() => setLocale('en')}>
      English
    </button>
  )
}

it('renders API-hosted media and keeps the previous release visible while switching locales', async () => {
  const release = {
    id: 'kit-media',
    anchor: 'v1-4-0',
    version: '1.4.0',
    date: '2026-09-24',
    latest: true,
    items: [],
    media: [
      { kind: 'image', type: 'image/gif', url: '/api/changelog/media/demo.gif', alt: 'Demo GIF' },
      {
        kind: 'video',
        type: 'video/mp4',
        url: '/api/changelog/media/demo.mp4',
        posterUrl: '/api/changelog/media/poster.png',
        alt: 'Demo clip',
      },
    ],
  }
  let finishEnglish!: (response: Response) => void
  const english = new Promise<Response>((resolve) => {
    finishEnglish = resolve
  })
  const fetch = vi.fn(async (url: string) => {
    if (url === `${apiBase}/api/changelog?locale=fr`) {
      return Response.json({
        locale: 'fr',
        releases: [{ ...release, title: 'Notes illustrées' }],
      })
    }
    if (url === `${apiBase}/api/changelog?locale=en`) return english
    return new Response(null, { status: 404 })
  })
  vi.stubGlobal('fetch', fetch)
  renderWithAppProviders(
    <>
      <LocaleButton />
      <ChangelogPage />
    </>,
  )

  expect(screen.getByRole('status')).toHaveTextContent('Chargement…')
  const french = await screen.findByRole('region', { name: 'Notes illustrées' })
  expect(french).toBeVisible()
  expect(screen.getByText('Dernière version')).toBeVisible()
  expect(screen.getByRole('img', { name: 'Demo GIF' })).toHaveAttribute(
    'src',
    'https://api.example.com/gateway/api/changelog/media/demo.gif',
  )
  const clip = screen.getByLabelText('Demo clip')
  expect(clip).toHaveAttribute(
    'src',
    'https://api.example.com/gateway/api/changelog/media/demo.mp4',
  )
  expect(clip).toHaveAttribute(
    'poster',
    'https://api.example.com/gateway/api/changelog/media/poster.png',
  )

  await userEvent.setup().click(screen.getByRole('button', { name: 'English' }))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(`${apiBase}/api/changelog?locale=en`, expect.anything()),
  )
  expect(screen.getByRole('region', { name: 'Notes illustrées' })).toBe(french)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()

  finishEnglish(
    Response.json({ locale: 'en', releases: [{ ...release, title: 'Illustrated notes' }] }),
  )

  expect(await screen.findByRole('region', { name: 'Illustrated notes' })).toBeVisible()
  expect(screen.queryByRole('region', { name: 'Notes illustrées' })).not.toBeInTheDocument()
  expect(screen.getByText('Latest')).toBeVisible()
})

it('offers retry for malformed release notes instead of treating them as an empty result', async () => {
  let payload: unknown = { locale: 'fr', releases: [{ title: 'Incomplete release' }] }
  vi.stubGlobal('fetch', async () => Response.json(payload))
  renderWithAppProviders(<ChangelogPage />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByText('Aucune note de version pour le moment.')).not.toBeInTheDocument()

  payload = { locale: 'fr', releases: [] }
  await userEvent.setup().click(screen.getByRole('button', { name: 'Réessayer' }))

  expect(await screen.findByText('Aucune note de version pour le moment.')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
