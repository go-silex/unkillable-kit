import { type FocusEvent, useLayoutEffect, useRef } from 'react'

function focusControl(element: HTMLElement | null) {
  if (
    !element?.isConnected ||
    element.matches(':disabled, [aria-disabled="true"]') ||
    element.closest('[inert], [hidden]')
  ) {
    return false
  }
  element.focus()
  // Inside a shadow root, the document reports the host as the active element.
  return (element.getRootNode() as Document | ShadowRoot).activeElement === element
}

function restoreFocus(
  popup: HTMLElement,
  editor: HTMLElement | null,
  previous: HTMLElement | null,
) {
  const invalidFields = editor?.querySelectorAll<HTMLElement>('[aria-invalid="true"], :invalid')
  if (invalidFields) {
    for (const field of invalidFields) {
      if (focusControl(field)) return
    }
  }
  if (focusControl(previous)) return
  focusControl(popup.querySelector('button[type="submit"]:enabled, button[type="button"]:enabled'))
}

export function usePendingFocus(open: boolean, busy: boolean, discardOpen: boolean) {
  const popupRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<HTMLDivElement>(null)
  const lastFocused = useRef<HTMLElement | null>(null)
  const wasBusy = useRef(false)

  useLayoutEffect(() => {
    if (!open) {
      lastFocused.current = null
      wasBusy.current = false
      return
    }
    // Recorded before the popup exists: a delayed container can mount it mid-save.
    if (busy) wasBusy.current = true
    const popup = popupRef.current
    if (!popup || discardOpen) return
    if (busy) {
      popup.focus({ preventScroll: true })
      return
    }
    if (!wasBusy.current) return
    wasBusy.current = false
    restoreFocus(popup, editorRef.current, lastFocused.current)
  }, [open, busy, discardOpen])

  function rememberFocus(event: FocusEvent<HTMLDivElement>) {
    const { currentTarget, target } = event
    // React also delivers focus events from nested portals, which are not popup controls.
    if (
      target instanceof HTMLElement &&
      target !== currentTarget &&
      currentTarget.contains(target)
    ) {
      lastFocused.current = target
    }
  }

  return { popupRef, editorRef, rememberFocus }
}
