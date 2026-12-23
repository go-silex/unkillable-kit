import type { ComponentProps, MouseEvent as ReactMouseEvent } from 'react'
import { cn } from '../../lib/utils'
import { TableRow } from '../ui/table'

/** Clicks on these keep their own meaning. The row action is listed so a forwarded click stops there. */
const INTERACTIVE = [
  '[data-row-action]',
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'summary',
  'label',
  '[contenteditable]:not([contenteditable="false"])',
  ...[
    'alertdialog',
    'button',
    'checkbox',
    'combobox',
    'dialog',
    'link',
    'listbox',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'radio',
    'searchbox',
    'slider',
    'spinbutton',
    'switch',
    'tab',
    'textbox',
    'treeitem',
  ].map((role) => `[role="${role}"]`),
].join()

const DISABLED = ':disabled, [aria-disabled="true"], [data-disabled]'

function forwardToRowAction(event: ReactMouseEvent<HTMLTableRowElement>) {
  const row = event.currentTarget
  const target = event.target as Element
  // Clicks also bubble from nested tables and, through React, from portals opened in the row.
  if (target.closest('tr') !== row) return
  const control = target.closest(INTERACTIVE)
  if (control && row.contains(control)) return
  // Kit controls ignore the pointer while disabled, so the cell behind them gets the click.
  const { clientX, clientY } = event
  for (const { left, right, top, bottom } of Array.from(row.querySelectorAll(DISABLED), (element) =>
    element.getBoundingClientRect(),
  )) {
    if (clientX > left && clientX < right && clientY > top && clientY < bottom) return
  }
  // A near miss on a checkbox must not open the row.
  const cell = target.closest('td, th')
  if (cell?.querySelector('input[type="checkbox"], [role="checkbox"]')) return
  const { ctrlKey, metaKey, shiftKey, altKey } = event
  // Firefox selects the whole cell on Ctrl/Meta+click, so that selection does not count.
  const selection = ctrlKey || metaKey ? null : window.getSelection()
  if (
    selection?.toString() &&
    (row.contains(selection.anchorNode) || row.contains(selection.focusNode))
  )
    return
  const action = row.querySelector('[data-row-action]')
  if (!action || action.matches(':disabled, [aria-disabled="true"]')) return
  action.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      ctrlKey,
      metaKey,
      shiftKey,
      altKey,
    }),
  )
}

/**
 * A `TableRow` where a click on the row triggers the link or button marked `data-row-action`.
 * The row is not focusable: keyboard and assistive technology use that control.
 */
export function ActivatableTableRow({
  className,
  onClick,
  ...props
}: ComponentProps<typeof TableRow>) {
  return (
    <TableRow
      className={cn('cursor-pointer', className)}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) forwardToRowAction(event)
      }}
      {...props}
    />
  )
}
