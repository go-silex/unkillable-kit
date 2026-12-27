export const ACTIVE_MS = 8_000

export type Offer = {
  /** Undone, expired, dismissed or retired: the inverse can no longer run. */
  spent: boolean
  remaining: number
  dismiss: () => void
  /** Set while the card is mounted: takes it off screen without waiting for Sonner. */
  hide?: () => void
}

/** Past the visible limit, or behind the front card of a collapsed stack: Sonner hides both. */
export function isStackedAway(card: HTMLElement) {
  const { visible, front, expanded } = card.dataset
  return visible === 'false' || (front === 'false' && expanded === 'false')
}

/** Counts the active time of a mounted offer; returns its cleanup, which keeps the remainder. */
export function runClock(offer: Offer, card: HTMLElement): () => void {
  let hovered = false
  let focused = card.contains(document.activeElement)
  let startedAt = 0
  let timer: number | undefined

  function pause() {
    if (timer === undefined) return
    window.clearTimeout(timer)
    timer = undefined
    offer.remaining -= performance.now() - startedAt
  }
  function update() {
    if (offer.spent || hovered || focused || document.hidden || isStackedAway(card)) {
      pause()
      // The deadline passed before a delayed timer could run: pausing must not revive the offer.
      if (!offer.spent && offer.remaining <= 0) offer.dismiss()
      return
    }
    if (timer !== undefined) return
    startedAt = performance.now()
    timer = window.setTimeout(offer.dismiss, offer.remaining)
  }
  function onPointerEnter() {
    hovered = true
    update()
  }
  function onPointerLeave() {
    hovered = false
    update()
  }
  function onFocusIn() {
    focused = true
    update()
  }
  function onFocusOut(event: FocusEvent) {
    // Focus may move inside the card. When the window loses focus, the control stays active.
    const next = event.relatedTarget
    focused = (next instanceof Node && card.contains(next)) || card.contains(document.activeElement)
    update()
  }

  const stack = new MutationObserver(update)
  stack.observe(card, { attributeFilter: ['data-visible', 'data-front', 'data-expanded'] })
  card.addEventListener('pointerenter', onPointerEnter)
  card.addEventListener('pointerleave', onPointerLeave)
  card.addEventListener('focusin', onFocusIn)
  card.addEventListener('focusout', onFocusOut)
  document.addEventListener('visibilitychange', update)
  update()

  return () => {
    pause()
    stack.disconnect()
    card.removeEventListener('pointerenter', onPointerEnter)
    card.removeEventListener('pointerleave', onPointerLeave)
    card.removeEventListener('focusin', onFocusIn)
    card.removeEventListener('focusout', onFocusOut)
    document.removeEventListener('visibilitychange', update)
  }
}
