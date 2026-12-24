import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { Checkbox } from '../ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '../ui/dialog'
import { Table, TableBody, TableCell } from '../ui/table'
import { ActivatableTableRow } from './activatable-table-row'

function renderRow(
  action: ReactNode,
  cells?: ReactNode,
  onClick?: ComponentProps<'tr'>['onClick'],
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

function RouterLink(props: ComponentProps<'a'>) {
  return (
    <a href="#invoice" data-row-action {...props}>
      Invoice
    </a>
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
    renderRow(<RouterLink onClick={(event) => clicks.push(event.nativeEvent)} />)

    fireEvent.click(screen.getByRole('cell', { name: 'Draft' }), { [modifier]: true })

    expect(clicks).toHaveLength(1)
    expect(clicks[0]?.[modifier]).toBe(true)
    expect(clicks[0]?.defaultPrevented).toBe(false)
  },
)

it('forwards a pointer click as one, and leaves a keyboard click as is', async () => {
  const user = userEvent.setup()
  const clicks: MouseEvent[] = []
  renderRow(
    <button type="button" data-row-action onClick={(event) => clicks.push(event.nativeEvent)}>
      Invoice
    </button>,
  )

  fireEvent.click(screen.getByRole('cell', { name: 'Draft' }), {
    detail: 1,
    clientX: 40,
    clientY: 12,
  })
  screen.getByRole('button', { name: 'Invoice' }).focus()
  await user.keyboard('{Enter}')

  expect(clicks.map(({ detail, clientX, clientY }) => [detail, clientX, clientY])).toEqual([
    [1, 40, 12],
    [0, 0, 0],
  ])
})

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
        <Checkbox aria-label="Pin" />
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
    (onOpen: () => void) => <RouterLink aria-disabled="true" onClick={onOpen} />,
  ],
])('does nothing with a %s', (_name, action) => {
  const onOpen = vi.fn()
  renderRow(action(onOpen))

  fireEvent.click(screen.getByRole('cell', { name: 'Draft' }))

  expect(onOpen).not.toHaveBeenCalled()
})

it('does nothing on a disabled control that lets the pointer through', () => {
  const onOpen = vi.fn()
  renderRow(
    openButton(onOpen),
    <TableCell data-testid="secondary-cell">
      <button type="button" disabled>
        Archive
      </button>
    </TableCell>,
  )
  const secondary = screen.getByRole('button', { name: 'Archive' })
  secondary.getBoundingClientRect = () => new DOMRect(100, 10, 80, 20)
  const cell = screen.getByTestId('secondary-cell')

  fireEvent.click(cell, { clientX: 140, clientY: 20 })
  expect(onOpen).not.toHaveBeenCalled()

  fireEvent.click(cell, { clientX: 300, clientY: 20 })
  expect(onOpen).toHaveBeenCalledTimes(1)
})

it('opens from the space beside a link that wraps over several lines', () => {
  const onOpen = vi.fn()
  renderRow(<RouterLink onClick={onOpen} />)
  const link = screen.getByRole('link', { name: 'Invoice' })
  link.getBoundingClientRect = () => new DOMRect(0, 0, 200, 40)

  fireEvent.click(screen.getByRole('cell', { name: 'Invoice' }), { clientX: 180, clientY: 30 })
  expect(onOpen).toHaveBeenCalledTimes(1)
})

it('leaves a nested table row to itself', async () => {
  const user = userEvent.setup()
  const onOpen = vi.fn()
  const onOpenLine = vi.fn()
  renderRow(
    openButton(onOpen),
    <TableCell>
      <Table>
        <TableBody>
          <ActivatableTableRow>
            <TableCell>
              <button type="button" data-row-action onClick={onOpenLine}>
                Line
              </button>
            </TableCell>
            <TableCell>Nested</TableCell>
          </ActivatableTableRow>
        </TableBody>
      </Table>
    </TableCell>,
  )

  await user.click(screen.getByRole('cell', { name: 'Nested' }))
  expect(onOpenLine).toHaveBeenCalledTimes(1)
  expect(onOpen).not.toHaveBeenCalled()
})

it('ignores a dialog mounted inside the row', () => {
  const onOpen = vi.fn()
  renderRow(
    openButton(onOpen),
    <TableCell>
      <div role="dialog" aria-label="Details">
        <p>Dialog text</p>
      </div>
    </TableCell>,
  )

  fireEvent.click(screen.getByText('Dialog text'))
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
