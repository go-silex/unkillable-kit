import type { ChangelogReleaseView, ChangelogView } from '@kit/changelog'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { useLocale } from '../lib/locale'
import { createTestQueryClient } from '../test/query-client'
import { renderWithAppProviders } from '../test/render'
import { ChangelogPage } from './changelog'

const apiBase = vi.hoisted(() => {
  const base = 'https://api.example.com/gateway'
  vi.stubEnv('VITE_API_URL', base)
  return base
})

const mediaPrefix = '/api/changelog/media/'
const imagePath = `${mediaPrefix}${'a'.repeat(64)}.gif`
const videoPath = `${mediaPrefix}${'b'.repeat(64)}.mp4`
const posterPath = `${mediaPrefix}${'c'.repeat(64)}.png`
const release = {
  id: 'kit-media',
  anchor: 'v1-4-0',
  version: '1.4.0',
  date: '2026-09-24',
  latest: true,
  items: [],
  media: [],
} satisfies Omit<ChangelogReleaseView, 'title'>

function LocaleButton() {
  const { setLocale } = useLocale()
  return (
    <button type="button" onClick={() => setLocale('en')}>
      English
    </button>
  )
}

it('renders API-hosted media and shows loading while switching locales', async () => {
  const illustratedRelease = {
    ...release,
    media: [
      { kind: 'image', type: 'image/gif', url: imagePath, alt: 'Demo GIF' },
      {
        kind: 'video',
        type: 'video/mp4',
        url: videoPath,
        posterUrl: posterPath,
        alt: 'Demo clip',
      },
    ],
  } satisfies Omit<ChangelogReleaseView, 'title'>
  let finishEnglish!: (response: Response) => void
  const english = new Promise<Response>((resolve) => {
    finishEnglish = resolve
  })
  const fetch = vi.fn(async (url: string) => {
    if (url === `${apiBase}/api/changelog?locale=fr`) {
      return Response.json({
        locale: 'fr',
        releases: [{ ...illustratedRelease, title: 'Notes illustrées' }],
      } satisfies ChangelogView)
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
  expect(fetch).toHaveBeenCalledWith(
    'https://api.example.com/gateway/api/changelog?locale=fr',
    expect.anything(),
  )
  expect(screen.getByText('Dernière version')).toBeVisible()
  expect(screen.getByRole('img', { name: 'Demo GIF' })).toHaveAttribute(
    'src',
    `https://api.example.com/gateway${imagePath}`,
  )
  const clip = screen.getByLabelText('Demo clip')
  expect(clip).toHaveAttribute('src', `https://api.example.com/gateway${videoPath}`)
  expect(clip).toHaveAttribute('poster', `https://api.example.com/gateway${posterPath}`)

  await userEvent.setup().click(screen.getByRole('button', { name: 'English' }))
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(`${apiBase}/api/changelog?locale=en`, expect.anything()),
  )
  expect(french).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Loading…')

  finishEnglish(
    Response.json({
      locale: 'en',
      releases: [{ ...illustratedRelease, title: 'Illustrated notes' }],
    } satisfies ChangelogView),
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

  payload = { locale: 'fr', releases: [] } satisfies ChangelogView
  await userEvent.setup().click(screen.getByRole('button', { name: 'Réessayer' }))

  expect(await screen.findByText('Aucune note de version pour le moment.')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it.each([
  ['url', '//evil.example/x.gif'],
  ['posterUrl', 'https://evil.example/x.gif'],
  ['url', `${mediaPrefix}${'0'.repeat(63)}%2Fa.gif`],
  ['posterUrl', `${mediaPrefix}${'0'.repeat(63)}\\a.png`],
  ['url', `${videoPath}?x`],
  ['posterUrl', `${posterPath}#fragment`],
  ['url', mediaPrefix],
  ['posterUrl', `${mediaPrefix}extra/${'c'.repeat(64)}.png`],
  ['url', `${videoPath}\n`],
] as const)('blocks invalid %s URLs with a configured API base: %s', async (field, unsafeUrl) => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      locale: 'fr',
      releases: [
        {
          ...release,
          title: 'Notes illustrées',
          media: [
            {
              kind: 'video',
              type: 'video/mp4',
              url: videoPath,
              posterUrl: posterPath,
              alt: 'Demo clip',
              [field]: unsafeUrl,
            },
          ],
        },
      ],
    }),
  )
  renderWithAppProviders(<ChangelogPage />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByLabelText('Demo clip')).not.toBeInTheDocument()
})

it.each([500, 403])('hides releases after a background %i until retry succeeds', async (status) => {
  const client = createTestQueryClient()
  const queryKey = ['changelog', 'fr']
  let finishRetry!: (response: Response) => void
  const retry = new Promise<Response>((resolve) => {
    finishRetry = resolve
  })
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        locale: 'fr',
        releases: [{ ...release, title: 'Notes illustrées' }],
      } satisfies ChangelogView),
    )
    .mockResolvedValueOnce(new Response(null, { status }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockReturnValueOnce(retry)
  vi.stubGlobal('fetch', fetch)
  renderWithAppProviders(<ChangelogPage />, { queryClient: client })
  expect(await screen.findByRole('region', { name: 'Notes illustrées' })).toBeVisible()

  await act(async () => client.invalidateQueries({ queryKey }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByRole('region', { name: 'Notes illustrées' })).not.toBeInTheDocument()

  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Réessayer' }))
  await waitFor(() =>
    expect(client.getQueryState(queryKey)).toMatchObject({
      errorUpdateCount: 2,
      error: { status: 500 },
    }),
  )
  expect(screen.getByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByRole('region', { name: 'Notes illustrées' })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Réessayer' }))
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(screen.getByRole('alert')).toHaveTextContent('Chargement impossible')
  expect(screen.queryByRole('region', { name: 'Notes illustrées' })).not.toBeInTheDocument()

  finishRetry(
    Response.json({
      locale: 'fr',
      releases: [{ ...release, title: 'Notes actualisées' }],
    } satisfies ChangelogView),
  )
  expect(await screen.findByRole('region', { name: 'Notes actualisées' })).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})
