// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChangelogView as ChangelogViewData } from '../view'
import { ChangelogView } from './index'

const videoLabel = 'Jumping to a release using the menu'
const view: ChangelogViewData = {
  locale: 'en',
  releases: [
    {
      id: 'video',
      anchor: 'v1-4-0',
      version: '1.4.0',
      title: 'Release notes',
      date: '2026-11-29',
      latest: true,
      items: [],
      media: [
        {
          kind: 'video',
          type: 'video/mp4',
          url: '/api/changelog/media/demo.mp4',
          alt: videoLabel,
          posterUrl: '/api/changelog/media/poster.png',
        },
      ],
    },
  ],
}

function stubMotionPreference(initiallyReduced: boolean) {
  const preference = Object.assign(new EventTarget(), { matches: initiallyReduced })
  vi.stubGlobal('matchMedia', (query: string) =>
    query === '(prefers-reduced-motion: reduce)' ? preference : { matches: false },
  )
  return (reduced: boolean) => {
    preference.matches = reduced
    act(() => {
      preference.dispatchEvent(new Event('change'))
    })
  }
}

function stubVideoPlayback() {
  type Intersection = Pick<IntersectionObserverEntry, 'intersectionRatio' | 'isIntersecting'>
  const update = new Map<Element, (ratio: number) => void>()
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private target?: Element
      constructor(
        private callback: (entries: Intersection[]) => void,
        private options?: IntersectionObserverInit,
      ) {}

      observe(target: Element) {
        this.target = target
        const thresholds = [this.options?.threshold ?? 0].flat()
        let previous: { band: number; isIntersecting: boolean } | undefined
        update.set(target, (ratio) => {
          const isIntersecting = ratio > 0
          const band = thresholds.filter((threshold) => ratio >= threshold).length
          // Browsers notify only on an intersection change or a registered threshold crossing.
          if (previous?.band === band && previous.isIntersecting === isIntersecting) return
          previous = { band, isIntersecting }
          this.callback([{ intersectionRatio: ratio, isIntersecting }])
        })
      }

      disconnect() {
        if (this.target) update.delete(this.target)
      }
    },
  )
  const playing = new Set<HTMLMediaElement>()
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    playing.add(this)
  })
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playing.delete(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    return !playing.has(this)
  })
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  return {
    play,
    pause,
    setVisibility: (video: Element, ratio: number) =>
      act(() => {
        update.get(video)?.(ratio)
      }),
    setDocumentVisibility: (state: DocumentVisibilityState) => {
      visibility.mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    },
  }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('plays at half visibility and pauses when the video leaves view', () => {
  stubMotionPreference(false)
  const { play, setVisibility } = stubVideoPlayback()
  render(<ChangelogView view={view} />)
  const video = screen.getByLabelText(videoLabel)
  expect(play).not.toHaveBeenCalled()

  setVisibility(video, 0.49)
  expect(play).not.toHaveBeenCalled()

  setVisibility(video, 0.5)
  expect(play.mock.contexts).toEqual([video])
  expect(video).toHaveProperty('paused', false)

  setVisibility(video, 0.49)
  expect(video).toHaveProperty('paused', true)
})

it('defers preload until the video first intersects, even when motion is reduced', () => {
  stubMotionPreference(true)
  const { play, setVisibility } = stubVideoPlayback()
  render(<ChangelogView view={view} />)
  const video = screen.getByLabelText(videoLabel)
  expect(video).toHaveAttribute('poster', '/api/changelog/media/poster.png')

  setVisibility(video, 0)
  expect(video).toHaveAttribute('preload', 'none')
  setVisibility(video, 0.1)
  expect(video).toHaveAttribute('preload', 'metadata')
  setVisibility(video, 0)
  expect(video).toHaveAttribute('preload', 'metadata')
  expect(play).not.toHaveBeenCalled()
})

it.each(['reduced motion', 'missing matchMedia', 'missing IntersectionObserver'])(
  'does not start visible videos with %s',
  (condition) => {
    const { play, setVisibility } = stubVideoPlayback()
    stubMotionPreference(condition === 'reduced motion')
    if (condition === 'missing matchMedia') vi.stubGlobal('matchMedia', undefined)
    if (condition === 'missing IntersectionObserver') {
      vi.stubGlobal('IntersectionObserver', undefined)
    }
    render(<ChangelogView view={view} />)
    const video = screen.getByLabelText(videoLabel)

    setVisibility(video, 1)
    expect(video).not.toHaveAttribute('autoplay')
    expect(play).not.toHaveBeenCalled()
  },
)

it('pauses a playing video and stops autoplay when reduced motion is turned on', () => {
  const setReducedMotion = stubMotionPreference(false)
  const { play, pause, setVisibility, setDocumentVisibility } = stubVideoPlayback()
  render(<ChangelogView view={view} />)
  const video = screen.getByLabelText(videoLabel)
  setVisibility(video, 1)
  expect(video).toHaveProperty('paused', false)

  setReducedMotion(true)
  expect(pause.mock.contexts).toEqual([video])
  expect(video).toHaveProperty('paused', true)

  setVisibility(video, 0)
  setDocumentVisibility('hidden')
  setVisibility(video, 1)
  setDocumentVisibility('visible')
  expect(play).toHaveBeenCalledOnce()
})

it('pauses in a hidden tab and resumes only when the video is still in view', () => {
  stubMotionPreference(false)
  const { play, setVisibility, setDocumentVisibility } = stubVideoPlayback()
  setDocumentVisibility('hidden')
  const { unmount } = render(<ChangelogView view={view} />)
  const video = screen.getByLabelText(videoLabel)
  setVisibility(video, 1)
  expect(play).not.toHaveBeenCalled()

  setDocumentVisibility('visible')
  expect(video).toHaveProperty('paused', false)
  setDocumentVisibility('hidden')
  expect(video).toHaveProperty('paused', true)
  setDocumentVisibility('visible')
  expect(video).toHaveProperty('paused', false)

  setDocumentVisibility('hidden')
  setVisibility(video, 0.49)
  setDocumentVisibility('visible')
  expect(play.mock.contexts).toEqual([video, video])

  const removeListener = vi.spyOn(document, 'removeEventListener')
  unmount()
  expect(removeListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
})
