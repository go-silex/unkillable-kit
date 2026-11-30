import { XIcon } from 'lucide-react'
import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { cn } from '../../lib/utils'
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
import { Button } from '../ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog'
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '../ui/sheet'
import { usePendingFocus } from './use-pending-focus'

export type FormOverlayProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  variant?: 'dialog' | 'sheet'
  title: ReactNode
  description?: ReactNode
  children: ReactNode
  /** Return the submit promise; the App catches refusals and supplies error messages. */
  onSubmit: (event: FormEvent<HTMLFormElement>) => void | Promise<void>
  dirty?: boolean
  pending?: boolean
  error?: ReactNode
  submitDisabled?: boolean
  /** Use the App's confirmation host instead of the built-in discard prompt. */
  confirmDiscard?: () => Promise<boolean>
  /** The opener to focus on close; defaults to the previously focused element. */
  returnFocusRef?: RefObject<HTMLElement | null>
  labels: {
    submit: string
    pending?: string
    cancel: string
    close: string
    discardTitle: string
    discardDescription: string
    discardConfirm: string
    discardKeep: string
  }
  className?: string
}

export function FormOverlay({
  open,
  onOpenChange,
  variant = 'dialog',
  title,
  description,
  children,
  onSubmit,
  dirty = false,
  pending = false,
  error,
  submitDisabled = false,
  confirmDiscard,
  returnFocusRef,
  labels,
  className,
}: FormOverlayProps) {
  const { busy, discardOpen, setDiscardOpen, dismiss, submit, discardDraft } = useFormInteractions({
    open,
    onOpenChange,
    onSubmit,
    dirty,
    pending,
    submitDisabled,
    confirmDiscard,
  })
  const { popupRef, editorRef, rememberFocus } = usePendingFocus(open, busy, discardOpen)

  const isSheet = variant === 'sheet'
  const Root = isSheet ? Sheet : Dialog
  const Content = isSheet ? SheetContent : DialogContent
  const Close = isSheet ? SheetClose : DialogClose
  const Header = isSheet ? SheetHeader : DialogHeader
  const Title = isSheet ? SheetTitle : DialogTitle
  const Description = isSheet ? SheetDescription : DialogDescription

  return (
    <Root
      open={open}
      onOpenChange={(next, details) => {
        if (next) return
        details.cancel()
        void dismiss()
      }}
    >
      <Content
        ref={popupRef}
        onFocusCapture={rememberFocus}
        className={cn(
          isSheet
            ? 'gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl'
            : 'flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0',
          className,
        )}
        showCloseButton={false}
        initialFocus={true}
        finalFocus={() => {
          const target = returnFocusRef?.current
          return target?.isConnected ? target : true
        }}
        inert={!open}
      >
        <Header className="shrink-0 gap-2 p-4 pr-12">
          <Title>{title}</Title>
          {description != null && <Description>{description}</Description>}
        </Header>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit} aria-busy={busy}>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-1 pb-4">
            <div ref={editorRef} inert={busy} className="flex flex-col gap-4">
              {children}
            </div>
            {error != null && (
              <div role="alert" className="text-sm text-destructive">
                {error}
              </div>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t bg-muted/50 p-4">
            <Button type="button" variant="outline" disabled={busy} onClick={() => void dismiss()}>
              {labels.cancel}
            </Button>
            <Button type="submit" disabled={busy || submitDisabled}>
              {busy ? (labels.pending ?? labels.submit) : labels.submit}
            </Button>
          </div>
        </form>
        <Close
          disabled={busy}
          aria-label={labels.close}
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="absolute top-2 right-2"
            />
          }
        >
          <XIcon aria-hidden="true" />
        </Close>
        <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
          <AlertDialogContent inert={!discardOpen}>
            <AlertDialogHeader>
              <AlertDialogTitle>{labels.discardTitle}</AlertDialogTitle>
              <AlertDialogDescription>{labels.discardDescription}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{labels.discardKeep}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={busy}
                focusableWhenDisabled
                onClick={discardDraft}
              >
                {labels.discardConfirm}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Content>
    </Root>
  )
}

function useFormInteractions({
  open,
  onOpenChange,
  onSubmit,
  dirty = false,
  pending = false,
  submitDisabled = false,
  confirmDiscard,
}: Pick<
  FormOverlayProps,
  'open' | 'onOpenChange' | 'onSubmit' | 'dirty' | 'pending' | 'submitDisabled' | 'confirmDiscard'
>) {
  const [discardOpen, setDiscardOpen] = useState(false)
  const discardOpenRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const sessionRef = useRef<{ submitting: boolean; confirming: boolean } | null>(null)
  const confirmationInstanceRef = useRef<symbol | null>(null)
  const pendingRef = useRef(pending)
  const busy = pending || submitting

  if (!open && discardOpen) setDiscardOpen(false)
  if (!open && submitting) setSubmitting(false)

  useLayoutEffect(() => {
    pendingRef.current = pending
    if (open) {
      sessionRef.current ??= { submitting: false, confirming: false }
    } else {
      sessionRef.current = null
      discardOpenRef.current = false
    }
  }, [open, pending])

  useLayoutEffect(() => {
    // Confirmations cannot outlive this instance; submissions can survive a Suspense hide.
    confirmationInstanceRef.current = Symbol()
    return () => {
      confirmationInstanceRef.current = null
    }
  }, [])

  function changeDiscardOpen(next: boolean) {
    discardOpenRef.current = next
    setDiscardOpen(next)
  }

  async function dismiss() {
    const session = sessionRef.current
    if (!session || pending || session.submitting || discardOpenRef.current || session.confirming)
      return
    if (!dirty) {
      onOpenChange(false)
      return
    }
    if (!confirmDiscard) {
      changeDiscardOpen(true)
      return
    }
    const instance = confirmationInstanceRef.current
    if (!instance) return
    session.confirming = true
    try {
      const confirmed = await confirmDiscard().catch(() => false)
      const sameInstance = confirmationInstanceRef.current === instance
      if (confirmed && sameInstance && sessionRef.current === session && !pendingRef.current) {
        onOpenChange(false)
      }
    } finally {
      session.confirming = false
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    if (event.target !== event.currentTarget) return
    event.stopPropagation()
    event.preventDefault()
    const session = sessionRef.current
    if (
      !session ||
      pending ||
      session.submitting ||
      submitDisabled ||
      discardOpenRef.current ||
      session.confirming
    )
      return
    session.submitting = true
    setSubmitting(true)
    try {
      await onSubmit(event)
    } finally {
      if (sessionRef.current === session) {
        session.submitting = false
        setSubmitting(false)
      }
    }
  }

  function discardDraft() {
    const session = sessionRef.current
    if (!session || pending || session.submitting || !discardOpenRef.current) return
    changeDiscardOpen(false)
    onOpenChange(false)
  }

  return { busy, discardOpen, setDiscardOpen: changeDiscardOpen, dismiss, submit, discardDraft }
}
