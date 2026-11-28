import { type RefObject, useEffect, useRef, useSyncExternalStore } from 'react'
import type { ChangelogReleaseView } from '../view'

const releaseEvents = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
const settleMs = 5_000

function readAnchor() {
  try {
    return decodeURIComponent(window.location.hash.slice(1))
  } catch {
    return ''
  }
}

function subscribeToAnchor(onChange: () => void) {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

export function useChangelogAnchor(
  rootRef: RefObject<HTMLDivElement | null>,
  releases: readonly ChangelogReleaseView[],
) {
  // Keep the deadline across effect cleanup/replay without scrolling a second time.
  const deadlines = useRef(new Map<string, number>())
  const hash = useSyncExternalStore(subscribeToAnchor, readAnchor, () => '')
  const anchor = releases.some((release) => release.anchor === hash) ? hash : ''

  useEffect(() => {
    const root = rootRef.current
    if (!(root && anchor)) return

    const target = () => {
      const section = root.ownerDocument.getElementById(anchor)
      return section && root.contains(section) ? section : null
    }

    const section = target()
    if (!section) return
    let deadline = deadlines.current.get(anchor)
    if (deadline === undefined) {
      section.scrollIntoView?.()
      deadline = typeof ResizeObserver === 'undefined' ? 0 : Date.now() + settleMs
      deadlines.current.set(anchor, deadline)
    }
    if (deadline <= Date.now() || typeof ResizeObserver === 'undefined') return

    // Media above the target can shift its position after the first scroll.
    let following = true
    const observer = new ResizeObserver(() => {
      if (following && readAnchor() === anchor) target()?.scrollIntoView?.()
    })
    const timer = window.setTimeout(stopFollowing, deadline - Date.now())

    function disconnect() {
      following = false
      observer.disconnect()
      window.clearTimeout(timer)
      for (const event of releaseEvents) {
        window.removeEventListener(event, stopFollowing, true)
      }
    }

    function stopFollowing() {
      deadlines.current.set(anchor, 0)
      disconnect()
    }

    for (const event of releaseEvents) {
      window.addEventListener(event, stopFollowing, { capture: true, passive: true })
    }
    observer.observe(root)
    return () => {
      if (readAnchor() !== anchor) deadlines.current.set(anchor, 0)
      if (following) disconnect()
    }
  }, [anchor, rootRef])
}
