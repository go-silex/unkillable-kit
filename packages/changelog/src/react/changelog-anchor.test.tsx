// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChangelogView as ChangelogViewData } from '../view'
import { ChangelogView } from './index'

const release = {
  id: 'release-notes',
  anchor: 'v1-3-0',
  version: '1.3.0',
  date: '2026-07-01',
  latest: true,
  title: 'Release notes',
  items: [],
  media: [],
}
const view: ChangelogViewData = { locale: 'en', releases: [release] }
const translated: ChangelogViewData = {
  locale: 'fr',
  releases: [{ ...release, title: 'Notes de version' }],
}

function stubLayout() {
  vi.useFakeTimers()
  window.history.replaceState(null, '', '#v1-3-0')
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  const observers = new Map<Element, () => void>()
  const disconnect = vi.fn()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private targets = new Set<Element>()
      constructor(private callback: () => void) {}

      observe(target: Element) {
        this.targets.add(target)
        observers.set(target, this.callback)
      }

      disconnect() {
        for (const target of this.targets) observers.delete(target)
        this.targets.clear()
        disconnect()
      }
    },
  )
  return { scroll, disconnect, resize: (target: Element) => observers.get(target)?.() }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('scrolls to a percent-encoded deep link when the matching release arrives', () => {
  window.history.replaceState(null, '', '#v1%2D3%2D0')
  vi.stubGlobal('ResizeObserver', undefined)
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  const { rerender } = render(<ChangelogView view={{ ...view, releases: [] }} />)
  expect(scroll).not.toHaveBeenCalled()

  rerender(<ChangelogView view={view} />)
  rerender(<ChangelogView view={translated} />)

  expect(scroll.mock.contexts).toEqual([screen.getByRole('region', { name: 'Notes de version' })])
})

it('realigns a deep link without restarting for unchanged releases until the first user input', () => {
  const { scroll, resize, disconnect } = stubLayout()
  const { container, rerender } = render(<ChangelogView view={view} />)
  const target = screen.getByRole('region', { name: 'Release notes' })
  const root = container.firstElementChild!
  const timersInUse = vi.getTimerCount()

  rerender(<ChangelogView view={{ ...view }} />)
  expect(scroll.mock.contexts).toEqual([target])
  resize(root)
  expect(scroll.mock.contexts).toEqual([target, target])

  fireEvent.wheel(window)
  resize(root)
  rerender(<ChangelogView view={{ ...translated }} />)
  expect(scroll.mock.contexts).toEqual([target, target])
  expect(disconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(timersInUse - 1)
})

it('stops following as soon as a new release array renders, before any user input', () => {
  const { scroll, resize, disconnect } = stubLayout()
  const { container, rerender } = render(<ChangelogView view={view} />)
  const root = container.firstElementChild!
  const target = screen.getByRole('region', { name: 'Release notes' })
  expect(scroll.mock.contexts).toEqual([target])

  vi.advanceTimersByTime(1_000)
  rerender(<ChangelogView view={translated} />)
  resize(root)

  expect(screen.getByRole('region', { name: 'Notes de version' })).toBe(target)
  expect(scroll.mock.contexts).toEqual([target])
  expect(disconnect).toHaveBeenCalledOnce()
})

it('follows for only five seconds, even with Strict Mode effect replay', () => {
  const { scroll, resize, disconnect } = stubLayout()
  const { container, rerender } = render(<ChangelogView view={view} />, { reactStrictMode: true })
  const root = container.firstElementChild!
  const target = screen.getByRole('region', { name: 'Release notes' })
  vi.advanceTimersByTime(4_999)
  resize(root)
  expect(scroll.mock.contexts).toEqual([target, target])

  disconnect.mockClear()
  vi.advanceTimersByTime(1)
  resize(root)
  rerender(<ChangelogView view={{ ...view }} />)
  expect(scroll.mock.contexts).toEqual([target, target])
  expect(disconnect).toHaveBeenCalledOnce()
})

it('removes the deep-link timer and observation on unmount', () => {
  const { scroll, resize, disconnect } = stubLayout()
  const { container, unmount } = render(<ChangelogView view={view} />)
  const root = container.firstElementChild!
  const timersInUse = vi.getTimerCount()

  unmount()
  expect(vi.getTimerCount()).toBe(timersInUse - 1)
  resize(root)
  fireEvent.wheel(window)
  vi.advanceTimersByTime(5_000)
  expect(scroll).toHaveBeenCalledOnce()
  expect(disconnect).toHaveBeenCalledOnce()
})

it('ignores a malformed percent-encoded link', () => {
  window.history.replaceState(null, '', '#v1%Z')
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')

  render(<ChangelogView view={view} />)
  expect(scroll).not.toHaveBeenCalled()
})
