// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChangelogView as ChangelogViewData } from '../view'
import { ChangelogView } from './index'

const view: ChangelogViewData = {
  locale: 'en-US',
  releases: [
    {
      id: 'kit-media',
      anchor: 'v1-4-0',
      version: '1.4.0',
      date: '2026-09-24',
      latest: true,
      title: 'Illustrated release notes',
      summary: 'A look at what changed in the Kit.',
      items: [
        { text: 'Share a link to a release.', category: 'new' },
        { text: 'Find older releases more easily.', category: 'improved' },
        { text: 'The sample list keeps its order.' },
      ],
      media: [
        {
          kind: 'image',
          type: 'image/gif',
          url: '/api/changelog/media/demo.gif',
          alt: 'A link copied from the version menu',
          width: 240,
          height: 120,
        },
        {
          kind: 'video',
          type: 'video/mp4',
          url: '/api/changelog/media/demo.mp4',
          alt: 'Jumping to a release using the menu',
          posterUrl: '/api/changelog/media/poster.png',
          width: 320,
          height: 180,
        },
      ],
    },
    {
      id: 'kit-notes',
      anchor: 'v1-3-0',
      version: '1.3.0',
      date: '2026-07-01',
      latest: false,
      title: 'Release notes',
      items: [{ text: 'Empty lists no longer jump.', category: 'fixed' }],
      media: [],
    },
  ],
}

const imageLabel = 'A link copied from the version menu'
const videoLabel = 'Jumping to a release using the menu'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('ChangelogView', () => {
  it('links releases newest-first, identifies the latest and labels categories', () => {
    render(<ChangelogView view={view} />)

    const links = within(screen.getByRole('navigation', { name: 'Versions' })).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['v1.4.0', '#v1-4-0'],
      ['v1.3.0', '#v1-3-0'],
    ])
    const latest = screen.getByRole('region', { name: 'Illustrated release notes' })
    const previous = screen.getByRole('region', { name: 'Release notes' })
    expect(latest).toHaveAttribute('id', 'v1-4-0')
    expect(previous).toHaveAttribute('id', 'v1-3-0')
    expect(within(latest).getByRole('heading', { level: 2 })).toHaveTextContent(
      'Illustrated release notes',
    )
    expect(within(latest).getByText('Sep 24, 2026')).toHaveAttribute('datetime', '2026-09-24')
    expect(within(latest).getByText('Latest')).toBeVisible()
    expect(within(previous).queryByText('Latest')).not.toBeInTheDocument()
    expect(within(latest).getByText('A look at what changed in the Kit.')).toBeVisible()
    expect(within(latest).getByText('Share a link to a release.')).toHaveTextContent(/^New/)
    expect(within(latest).getByText('Find older releases more easily.')).toHaveTextContent(
      /^Improved/,
    )
    expect(within(latest).getByText('The sample list keeps its order.')).toHaveTextContent(
      /^The sample list keeps its order\.$/,
    )
    expect(within(previous).getByText('Empty lists no longer jump.')).toHaveTextContent(/^Fixed/)
  })

  it('renders a sized, lazy image and replaces it with visible alt text on failure', () => {
    render(<ChangelogView view={view} />)

    const image = screen.getByRole('img', { name: imageLabel })
    expect(image).toHaveAttribute('src', '/api/changelog/media/demo.gif')
    expect(image).toHaveAttribute('loading', 'lazy')
    expect(image).toHaveAttribute('decoding', 'async')
    expect(image).toHaveAttribute('width', '240')
    expect(image).toHaveAttribute('height', '120')
    fireEvent.error(image)
    expect(image).not.toBeInTheDocument()
    expect(screen.getByText(imageLabel)).toBeVisible()
  })

  it('renders a playable video, enables autoplay without reduced motion and recovers from failure', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query !== '(prefers-reduced-motion: reduce)',
    }))
    render(<ChangelogView view={view} />)

    const video = screen.getByLabelText(videoLabel)
    expect(video).toHaveAttribute('src', '/api/changelog/media/demo.mp4')
    expect(video).toHaveAttribute('controls')
    expect(video).toHaveProperty('muted', true)
    expect(video).toHaveAttribute('loop')
    expect(video).toHaveAttribute('playsinline')
    expect(video).toHaveAttribute('preload', 'metadata')
    expect(video).toHaveAttribute('poster', '/api/changelog/media/poster.png')
    expect(video).toHaveAttribute('width', '320')
    expect(video).toHaveAttribute('height', '180')
    expect(video).toHaveAttribute('autoplay')
    fireEvent.error(video)
    expect(video).not.toBeInTheDocument()
    expect(screen.getByText(videoLabel)).toBeVisible()
  })

  it('disables autoplay when reduced motion matches', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    }))
    render(<ChangelogView view={view} />)
    expect(screen.getByLabelText(videoLabel)).not.toHaveAttribute('autoplay')
  })

  it('disables autoplay when matchMedia is unavailable', () => {
    vi.stubGlobal('matchMedia', undefined)
    render(<ChangelogView view={view} />)
    expect(screen.getByLabelText(videoLabel)).not.toHaveAttribute('autoplay')
  })

  it('scrolls the requested section when the release data arrives', () => {
    window.history.replaceState(null, '', '#v1%2D3%2D0')
    vi.stubGlobal('ResizeObserver', undefined)
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    const { rerender } = render(<ChangelogView view={{ ...view, releases: [] }} />)
    expect(scroll).not.toHaveBeenCalled()

    rerender(<ChangelogView view={view} />)

    expect(scroll.mock.contexts).toEqual([screen.getByRole('region', { name: 'Release notes' })])
  })

  it('realigns a deep link when its layout changes until the user scrolls', () => {
    window.history.replaceState(null, '', '#v1-3-0')
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
    const disconnect = vi.fn()
    let resize: (() => void) | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback
        }
        observe = vi.fn()
        disconnect = disconnect
      },
    )
    render(<ChangelogView view={view} />)
    const target = screen.getByRole('region', { name: 'Release notes' })

    resize?.()
    expect(scroll.mock.contexts).toEqual([target, target])

    fireEvent.wheel(window)
    resize?.()
    expect(scroll.mock.contexts).toEqual([target, target])
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('stops realigning the deep link on unmount', () => {
    window.history.replaceState(null, '', '#v1-3-0')
    const disconnect = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn()
        disconnect = disconnect
      },
    )
    const { unmount } = render(<ChangelogView view={view} />)
    expect(disconnect).not.toHaveBeenCalled()

    unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('ignores a malformed percent-encoded link', () => {
    window.history.replaceState(null, '', '#v1%Z')
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')

    render(<ChangelogView view={view} />)
    expect(scroll).not.toHaveBeenCalled()
  })

  it('renders an overridable empty state without a version navigation', () => {
    const emptyView = { ...view, releases: [] }
    const { rerender } = render(<ChangelogView view={emptyView} />)
    expect(screen.getByText('No release notes yet.')).toBeVisible()
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()

    rerender(<ChangelogView view={emptyView} messages={{ empty: 'Aucune version.' }} />)
    expect(screen.getByText('Aucune version.')).toBeVisible()
  })

  it('merges category overrides and uses the supplied date formatter with the DTO locale', () => {
    render(
      <ChangelogView
        view={view}
        messages={{ versions: 'Releases', latest: 'Current', categories: { new: 'Added' } }}
        formatDate={(date, locale) => [locale, date].join(': ')}
      />,
    )

    expect(screen.getByRole('navigation', { name: 'Releases' })).toBeVisible()
    expect(screen.getByText('Current')).toBeVisible()
    expect(screen.getByText('Added')).toBeVisible()
    expect(screen.getByText('Improved')).toBeVisible()
    expect(screen.getByText('en-US: 2026-09-24')).toHaveAttribute('datetime', '2026-09-24')
  })

  it('uses the localized unavailable label when the failed media has no alt text', () => {
    const release = view.releases[0]!
    const media = [{ ...release.media[0]!, alt: '' }]
    const { container } = render(
      <ChangelogView
        view={{ ...view, releases: [{ ...release, media }] }}
        messages={{ mediaUnavailable: 'Média indisponible' }}
      />,
    )

    fireEvent.error(container.querySelector('img')!)
    expect(screen.getByText('Média indisponible')).toBeVisible()
  })
})
