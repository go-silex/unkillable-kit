import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../ui/dialog'
import { Table, TableBody, TableCell } from '../ui/table'
import { ActivatableTableRow } from './activatable-table-row'

function renderRow(
  action: ReactNode,
  cells?: ReactNode,
  onClick?: React.ComponentProps<'tr'>['onClick'],
) {
  return render(
    <Table>
      <TableBody>
        <ActivatableTableRow onClick={onClick}>
          <TableCell>{action}</TableCell>
          <TableCell>Draft</TableCell>
          {cells}
        </ActivatableTableRow>
      </TableBody>
    </Table>,
  )
}

function openButton(onOpen: () => void) {
  return (
    <button type="button" data-row-action onClick={onOpen}>
      Invoice
    </button>
  )
}

it('opens once from a click on the row or on the control', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  renderRow(openButton(onOpen))

  await user.click(screen.getByRole('cell', { name: 'Draft' }))
  expect(onOpen).toHaveBeenCalledTimes(1)

  await user.click(screen.getByRole('button', { name: 'Invoice' }))
  expect(onOpen).toHaveBeenCalledTimes(2)
})

it.each(['ctrlKey', 'metaKey'] as const)(
  'passes %s to the row link and leaves the click to the browser',
  (modifier) => {
    const clicks: MouseEvent[] = []
    renderRow(
      // biome-ignore lint/a11y/useValidAnchor: a link whose handler records what reaches it.
      <a href="#invoice" data-row-action onClick={(event) => clicks.push(event.nativeEvent)}>
        Invoice
      </a>,
    )

    fireEvent.click(screen.getByRole('cell', { name: 'Draft' }), { [modifier]: true })

    expect(clicks).toHaveLength(1)
    expect(clicks[0]?.[modifier]).toBe(true)
    expect(clicks[0]?.defaultPrevented).toBe(false)
  },
)

it('leaves checkboxes, their cells and other controls alone', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  const onArchive = vi.fn()
  renderRow(
    openButton(onOpen),
    <>
      <TableCell data-testid="native-cell">
        <input type="checkbox" aria-label="Select" />
      </TableCell>
      <TableCell data-testid="custom-cell">
        {/* biome-ignore lint/a11y/useSemanticElements: the custom checkbox case. */}
        <span role="checkbox" aria-checked="false" aria-label="Pin" tabIndex={0} />
      </TableCell>
      <TableCell>
        <button type="button" onClick={onArchive}>
          <span>Archive</span>
        </button>
      </TableCell>
    </>,
  )

  await user.click(screen.getByRole('checkbox', { name: 'Select' }))
  await user.click(screen.getByTestId('native-cell'))
  await user.click(screen.getByRole('checkbox', { name: 'Pin' }))
  await user.click(screen.getByTestId('custom-cell'))
  await user.click(screen.getByText('Archive'))

  expect(screen.getByRole('checkbox', { name: 'Select' })).toBeChecked()
  expect(onArchive).toHaveBeenCalledTimes(1)
  expect(onOpen).not.toHaveBeenCalled()
})

it('ignores clicks inside a dialog portalled out of the row', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  renderRow(
    openButton(onOpen),
    <TableCell>
      <Dialog>
        <DialogTrigger>Details</DialogTrigger>
        <DialogContent closeLabel="Close">
          <DialogTitle>Invoice details</DialogTitle>
          <DialogDescription>Due next week.</DialogDescription>
        </DialogContent>
      </Dialog>
    </TableCell>,
  )

  await user.click(screen.getByRole('button', { name: 'Details' }))
  await user.click(screen.getByText('Due next week.'))

  expect(onOpen).not.toHaveBeenCalled()
})

it.each([
  [
    'disabled button',
    (onOpen: () => void) => <button type="button" data-row-action disabled onClick={onOpen} />,
  ],
  [
    'aria-disabled link',
    (onOpen: () => void) => (
      // biome-ignore lint/a11y/useValidAnchor: the disabled link case.
      <a href="#invoice" data-row-action aria-disabled="true" onClick={onOpen}>
        Invoice
      </a>
    ),
  ],
])('does nothing with a %s', (_name, action) => {
  const onOpen = vi.fn()
  renderRow(action(onOpen))

  fireEvent.click(screen.getByRole('cell', { name: 'Draft' }))

  expect(onOpen).not.toHaveBeenCalled()
})

it('lets the row onClick cancel the opening', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  renderRow(openButton(onOpen), null, (event) => event.preventDefault())

  await user.click(screen.getByRole('cell', { name: 'Draft' }))

  expect(onOpen).not.toHaveBeenCalled()
})

it('does not open on a plain click that ends a text selection in the row', () => {
  const onOpen = vi.fn()
  renderRow(openButton(onOpen))
  const cell = screen.getByRole('cell', { name: 'Draft' })

  window.getSelection()?.selectAllChildren(cell)
  fireEvent.click(cell)
  expect(onOpen).not.toHaveBeenCalled()

  // Firefox selects the cell itself on Ctrl/Meta+click.
  fireEvent.click(cell, { ctrlKey: true })
  expect(onOpen).toHaveBeenCalledTimes(1)

  window.getSelection()?.removeAllRanges()
  fireEvent.click(cell)
  expect(onOpen).toHaveBeenCalledTimes(2)
})
