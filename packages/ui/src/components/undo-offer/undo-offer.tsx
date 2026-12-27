import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { type ExternalToast, toast } from 'sonner'

const ACTIVE_MS = 8_000

/** Styling only: the offer owns its duration, action, id and closing. */
type UndoOfferStyle = Pick<
  ExternalToast,
  | 'actionButtonStyle'
  | 'className'
  | 'classNames'
  | 'closeButton'
  | 'description'
  | 'descriptionClassName'
  | 'icon'
  | 'invert'
  | 'position'
  | 'richColors'
  | 'style'
  | 'testId'
  | 'unstyled'
>

export type UndoOfferOptions = UndoOfferStyle & {
  /** App-localized text of the undo button. */
  label: ReactNode
  /** The inverse operation. Runs at most once; the caller reports its result and errors. */
  onUndo: () => void | Promise<void>
}

/** Shows the offer and returns a function that dismisses it without undoing. */
export type OfferUndo = (message: ReactNode, options: UndoOfferOptions) => () => void

type Offer = {
  /** Undone, expired, dismissed or retired: the inverse can no longer run. */
  spent: boolean
  remaining: number
  dismiss: () => void
  /** Set while the card is mounted: takes it off screen without waiting for Sonner. */
  hide?: () => void
}

type Scope = {
  accountId: string | null
  organizationId: string | null
  retired: boolean
  offers: Set<Offer>
}

type UndoOfferContextValue = {
  offerUndo: OfferUndo
  attachHost: (host: object) => () => void
}

const UndoOfferContext = createContext<UndoOfferContextValue | null>(null)

function createScope(accountId: string | null, organizationId: string | null): Scope {
  return { accountId, organizationId, retired: false, offers: new Set() }
}

function retire(scope: Scope) {
  scope.retired = true
  for (const offer of scope.offers) {
    offer.hide?.()
    // Even without a card: Sonner replays toasts still active to the next Toaster.
    offer.dismiss()
  }
}

function publish(
  scope: Scope,
  message: ReactNode,
  { label, onUndo, ...style }: UndoOfferOptions,
): () => void {
  function spend() {
    offer.spent = true
    scope.offers.delete(offer)
  }
  const offer: Offer = {
    spent: false,
    remaining: ACTIVE_MS,
    dismiss() {
      spend()
      toast.dismiss(id)
    },
  }
  scope.offers.add(offer)
  const id = toast(<UndoOfferClock offer={offer}>{message}</UndoOfferClock>, {
    ...style,
    // The offer keeps its own clock: Sonner's does not pause on focus.
    duration: Number.POSITIVE_INFINITY,
    action: {
      label,
      onClick() {
        if (offer.spent) return
        offer.dismiss()
        void onUndo()
      },
    },
    onDismiss: spend,
  })
  return offer.dismiss
}

function UndoOfferClock({ offer, children }: { offer: Offer; children: ReactNode }) {
  const content = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const card = content.current?.closest<HTMLElement>('[data-sonner-toast]')
    if (!card) return
    const hide = () => card.style.setProperty('display', 'none', 'important')
    // Spent before Sonner rendered it: never paint it.
    if (offer.spent) {
      hide()
      return
    }
    offer.hide = hide
    const stop = runClock(offer, card)
    return () => {
      stop()
      offer.hide = undefined
    }
  }, [offer])

  return (
    <div ref={content} style={{ display: 'contents' }}>
      {children}
    </div>
  )
}

/** Counts the active time of a mounted offer; returns its cleanup, which keeps the remainder. */
function runClock(offer: Offer, card: HTMLElement): () => void {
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
    const { visible, front, expanded } = card.dataset
    // Past the visible limit, or behind the front card of a collapsed stack: Sonner hides both.
    const stackedAway = visible === 'false' || (front === 'false' && expanded === 'false')
    if (offer.spent || hovered || focused || document.hidden || stackedAway) {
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

/**
 * Bounds undo offers to one account in one Organization and to the `Toaster` rendered inside it.
 * Mount it above that `Toaster` and every caller of `useUndoOffer`.
 */
export function UndoOfferProvider({
  accountId,
  organizationId,
  children,
}: {
  accountId: string | null
  organizationId: string | null
  children?: ReactNode
}) {
  const [scope, setScope] = useState(() => createScope(accountId, organizationId))
  if (scope.accountId !== accountId || scope.organizationId !== organizationId) {
    // Always a new scope, never a lookup: returning to an Organization revives nothing.
    setScope(createScope(accountId, organizationId))
  }

  const committed = useRef(scope)
  const host = useRef<object | null>(null)
  const attached = useRef(false)

  // Before paint, so the previous scope's offers are never shown in the new one.
  useLayoutEffect(() => {
    const previous = committed.current
    committed.current = scope
    if (previous !== scope) retire(previous)
  }, [scope])

  const attachHost = useCallback((next: object) => {
    function renew() {
      retire(committed.current)
      setScope((current) => createScope(current.accountId, current.organizationId))
    }
    if (host.current && host.current !== next) renew()
    host.current = next
    attached.current = true
    return () => {
      if (host.current !== next) return
      attached.current = false
      // Strict Mode detaches and reattaches the same host at once: that is not a removal.
      queueMicrotask(() => {
        if (host.current !== next || attached.current) return
        host.current = null
        renew()
      })
    }
  }, [])

  const value = useMemo<UndoOfferContextValue>(
    () => ({
      attachHost,
      offerUndo(message, options) {
        if (scope.retired || !attached.current) return () => {}
        return publish(scope, message, options)
      },
    }),
    [attachHost, scope],
  )

  return <UndoOfferContext value={value}>{children}</UndoOfferContext>
}

/**
 * Returns `offerUndo`, bound to the account, Organization and `Toaster` of the current render.
 * Read it before starting a save and call that same function afterwards: once any of the three
 * has changed, it shows nothing.
 */
export function useUndoOffer(): OfferUndo {
  const context = useContext(UndoOfferContext)
  if (!context) throw new Error('useUndoOffer must be used within an UndoOfferProvider')
  return context.offerUndo
}

/** Ties the offers of the surrounding provider, if any, to the lifetime of this `Toaster`. */
export function useUndoOfferHost(enabled: boolean) {
  const attachHost = useContext(UndoOfferContext)?.attachHost
  // State survives Strict Mode's effect replay but not a remount, which must retire offers.
  const [host] = useState(() => ({}))
  useLayoutEffect(() => {
    if (enabled) return attachHost?.(host)
  }, [attachHost, enabled, host])
}
