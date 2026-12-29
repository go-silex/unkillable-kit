import type { ChangelogView } from '@kit/changelog'
import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

vi.hoisted(() => vi.stubEnv('VITE_API_URL', ''))

const imagePath = `/api/changelog/media/${'a'.repeat(64)}.gif`
const posterPath = `/api/changelog/media/${'b'.repeat(64)}.png`

function renderRelease(url: string, posterUrl: string) {
  const fetch = vi.fn(async () =>
    Response.json({
      locale: 'fr',
      releases: [
        {
          id: 'kit-media',
          anchor: 'v1-4-0',
          version: '1.4.0',
          date: '2026-09-24',
          latest: true,
          title: 'Notes illustrées',
          items: [],
          media: [
            { kind: 'image', type: 'image/gif', url, alt: 'Demo GIF' },
            {
              kind: 'video',
              type: 'video/mp4',
              url: `/api/changelog/media/${'c'.repeat(64)}.mp4`,
              posterUrl,
              alt: 'Demo clip',
            },
          ],
        },
      ],
    } satisfies ChangelogView),
  )
  vi.stubGlobal('fetch', fetch)
  renderWithAppProviders(<ChangelogPage />)
  return fetch
}

it('resolves media and poster paths to the page origin without an API base', async () => {
  const fetch = renderRelease(imagePath, posterPath)
  const image = await screen.findByRole('img', { name: 'Demo GIF' })
  expect(fetch).toHaveBeenCalledWith('/api/changelog?locale=fr', expect.anything())
  expect(image).toHaveAttribute('src', imagePath)
  expect(screen.getByLabelText('Demo clip')).toHaveAttribute('poster', posterPath)
})

it.each([
  ['//evil.example/x.gif', posterPath],
  [imagePath, 'https://evil.example/x.gif'],
  ['/api/changelog/media/../private.gif', posterPath],
])('blocks URLs outside the media route without an API base: %s / %s', async (url, posterUrl) => {
  renderRelease(url, posterUrl)

  expect(await screen.findByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByRole('img', { name: 'Demo GIF' })).not.toBeInTheDocument()
  expect(screen.queryByLabelText('Demo clip')).not.toBeInTheDocument()
})
