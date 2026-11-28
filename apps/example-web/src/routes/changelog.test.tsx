import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { useLocale } from '../lib/locale'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

function LocaleButton() {
  const { setLocale } = useLocale()
  return (
    <button type="button" onClick={() => setLocale('en')}>
      English
    </button>
  )
}

it('loads release notes and changes the API locale and visible copy when the user switches language', async () => {
  const release = {
    id: 'kit-media',
    anchor: 'v1-4-0',
    version: '1.4.0',
    date: '2026-09-24',
    latest: true,
    items: [],
    media: [],
  }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === '/api/changelog?locale=fr') {
      return Response.json({
        locale: 'fr',
        releases: [{ ...release, title: 'Notes illustrées' }],
      })
    }
    if (url === '/api/changelog?locale=en') {
      return Response.json({
        locale: 'en',
        releases: [{ ...release, title: 'Illustrated notes' }],
      })
    }
    return new Response(null, { status: 404 })
  })
  renderWithAppProviders(
    <>
      <LocaleButton />
      <ChangelogPage />
    </>,
  )

  expect(screen.getByRole('status')).toHaveTextContent('Chargement…')
  expect(await screen.findByRole('region', { name: 'Notes illustrées' })).toBeVisible()
  expect(screen.getByText('Dernière version')).toBeVisible()

  await userEvent.setup().click(screen.getByRole('button', { name: 'English' }))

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
