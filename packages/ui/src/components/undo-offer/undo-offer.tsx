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
import { ACTIVE_MS, isStackedAway, type Offer, runClock } from './undo-offer-clock'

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

type Scope = {
  accountId: string | null
  organizationId: string | null
  retired: boolean
  offers: Set<Offer>
}

type UndoOfferContextValue = {
  scope: Scope
  offerUndo: OfferUndo
  attachHost: (host: object) => () => void
}

// Text, so an offer never takes over a toast to which the App gave a numeric id.
let published = 0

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
  published += 1
  const id = `kit-undo-offer-${published}`
  const offer: Offer = {
    spent: false,
    remaining: ACTIVE_MS,
    dismiss() {
      spend()
      toast.dismiss(id)
    },
  }
  scope.offers.add(offer)
  const content = (
    <UndoOfferClock offer={offer} scope={scope}>
      {message}
    </UndoOfferClock>
  )
  toast(content, {
    ...style,
    id,
    // The offer keeps its own clock: Sonner's does not pause on focus.
    duration: Number.POSITIVE_INFINITY,
    action: {
      label,
      onClick(event) {
        if (offer.spent) return
        const card = event.currentTarget.closest<HTMLElement>('[data-sonner-toast]')
        if (card && isStackedAway(card)) {
          // Sonner hides the card by opacity: its button can still hold keyboard focus. Keep it.
          event.preventDefault()
          return
        }
        offer.dismiss()
        void onUndo()
      },
    },
    onDismiss: spend,
  })
  return offer.dismiss
}

function UndoOfferClock({
  offer,
  scope,
  children,
}: {
  offer: Offer
  scope: Scope
  children: ReactNode
}) {
  const content = useRef<HTMLDivElement>(null)
  // Sonner shows a toast in every mounted Toaster: only the one in its own scope may offer it.
  const hosted = useContext(UndoOfferContext)?.scope === scope

  useLayoutEffect(() => {
    const card = content.current?.closest<HTMLElement>('[data-sonner-toast]')
    if (!card) return
    const hide = () => card.style.setProperty('display', 'none', 'important')
    // Also spent before Sonner rendered it: never paint it.
    if (offer.spent || !hosted) {
      hide()
      return
    }
    offer.hide = hide
    const stop = runClock(offer, card)
    return () => {
      stop()
      offer.hide = undefined
    }
  }, [offer, hosted])

  return (
    <div ref={content} style={{ display: 'contents' }}>
      {children}
    </div>
  )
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
      scope,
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
