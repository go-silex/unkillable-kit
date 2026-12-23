import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../ui/alert-dialog'

type ConfirmationProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: ReactNode
  description: ReactNode
  children?: ReactNode
  /** Read on close: point it at a lasting control when the action removes the opener. */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** Where to mount; defaults to the enclosing overlay, then `document.body`. `null` waits. */
  container?: ComponentProps<typeof AlertDialogContent>['container']
}

export type ConfirmationPromptProps = ConfirmationProps & {
  labels: { confirm: string; cancel: string; pending?: string }
  /** Starts the action. The caller owns `pending` and decides when to close. */
  onConfirm: () => void
  pending?: boolean
  /** Keep Cancel and Escape available while the action is pending. */
  dismissWhilePending?: boolean
  /** Destructive prompts focus Cancel first; others focus the action. */
  destructive?: boolean
}

/** Controlled confirmation: the caller owns the action, its pending state and closing. */
export function ConfirmationPrompt({
  open,
  onOpenChange,
  title,
  description,
  children,
  labels,
  onConfirm,
  pending = false,
  dismissWhilePending = false,
  destructive = true,
  returnFocusRef,
  container,
}: ConfirmationPromptProps) {
  const popupRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const locked = pending && !dismissWhilePending
  const tone = destructive ? 'destructive' : 'default'
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next, details) => {
        if (locked) details.cancel()
        else onOpenChange(next)
      }}
    >
      <AlertDialogContent
        ref={popupRef}
        container={container}
        data-confirmation-prompt={tone}
        overlayProps={{ 'data-confirmation-prompt': tone }}
        initialFocus={() =>
          (destructive || pending) && !locked ? cancelRef.current : confirmRef.current
        }
        finalFocus={() => {
          if (focusMovedOutside(popupRef.current)) return false
          const target = returnFocusRef?.current
          return target?.isConnected ? target : true
        }}
        inert={!open}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel ref={cancelRef} disabled={locked}>
            {labels.cancel}
          </AlertDialogCancel>
          <AlertDialogAction
            ref={confirmRef}
            variant={tone}
            className="aria-disabled:opacity-50"
            disabled={pending}
            // A natively disabled button would drop focus behind the dialog.
            focusableWhenDisabled
            onClick={() => onConfirm()}
          >
            {pending ? (labels.pending ?? labels.confirm) : labels.confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function focusMovedOutside(popup: HTMLElement | null) {
  if (!popup) return false
  let active = popup.ownerDocument.activeElement
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
  return active !== null && active !== popup.ownerDocument.body && !popup.contains(active)
}

export type ConfirmationDialogProps = ConfirmationProps & {
  labels: { confirm: string; cancel: string; pending: string }
  onConfirm: () => void | Promise<void>
  onError: (error: unknown) => void
}

/** Confirmation that owns its action: locked while it runs, closed once it succeeds. */
export function ConfirmationDialog({
  open,
  onOpenChange,
  onConfirm,
  onError,
  ...prompt
}: ConfirmationDialogProps) {
  const [pending, setPending] = useState(false)
  const currentRun = useRef<symbol | null>(null)

  useEffect(() => {
    if (!open) return
    // A run cannot outlive its opening: it must not close or lock the next one.
    return () => {
      currentRun.current = null
      setPending(false)
    }
  }, [open])

  async function confirm() {
    if (currentRun.current) return
    const run = Symbol()
    currentRun.current = run
    setPending(true)
    try {
      await onConfirm()
      if (currentRun.current === run) onOpenChange(false)
    } catch (error) {
      onError(error)
    } finally {
      if (currentRun.current === run) {
        currentRun.current = null
        setPending(false)
      }
    }
  }

  return (
    <ConfirmationPrompt
      {...prompt}
      open={open}
      onOpenChange={onOpenChange}
      pending={pending}
      onConfirm={() => void confirm()}
    />
  )
}
