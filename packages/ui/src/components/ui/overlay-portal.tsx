import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { createContext, use } from 'react'

const InsideOverlay = createContext(false)

/**
 * Portal shared by dialogs, alert dialogs and sheets. A nested overlay follows its parent and
 * ignores `container`: an open modal hides everything outside itself from assistive technology.
 */
export function OverlayPortal({ container, children, ...props }: DialogPrimitive.Portal.Props) {
  const nested = use(InsideOverlay)
  return (
    <DialogPrimitive.Portal container={nested ? undefined : container} {...props}>
      <InsideOverlay value={true}>{children}</InsideOverlay>
    </DialogPrimitive.Portal>
  )
}
