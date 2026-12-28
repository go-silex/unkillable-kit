import type { FormOverlayProps } from '@kit/ui'
import type { Messages } from './fr'

type OverlayMessages = Pick<
  Messages,
  | 'save'
  | 'saving'
  | 'cancel'
  | 'formOverlayClose'
  | 'formOverlayDiscardTitle'
  | 'formOverlayDiscardDescription'
  | 'formOverlayDiscardConfirm'
  | 'formOverlayDiscardKeep'
>

/** One mapping for the three FormOverlay callers. The labels prop stays the contract. */
export function formOverlayLabels(m: OverlayMessages): FormOverlayProps['labels'] {
  return {
    submit: m.save,
    pending: m.saving,
    cancel: m.cancel,
    close: m.formOverlayClose,
    discardTitle: m.formOverlayDiscardTitle,
    discardDescription: m.formOverlayDiscardDescription,
    discardConfirm: m.formOverlayDiscardConfirm,
    discardKeep: m.formOverlayDiscardKeep,
  }
}
