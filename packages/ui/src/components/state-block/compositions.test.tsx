import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useMemo, useRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { ConfirmationDialog } from '../confirmation-dialog/confirmation-dialog'
import { SegmentedControl } from '../segmented-control/segmented-control'
import { SortableTableHead } from '../sortable-table-head/sortable-table-head'
import { StateAnnouncement, StateBlock, StateRegion } from './state-block'

function SortExample() {
  const [sorted, setSorted] = useState(false)
  return (
    <table>
      <thead>
        <tr>
          <SortableTableHead
            direction={sorted ? 'ascending' : 'none'}
            sortHint="Sort"
            announcement={sorted ? 'Name sorted ascending' : ''}
            onSort={() => setSorted(!sorted)}
          >
            Name
          </SortableTableHead>
        </tr>
      </thead>
    </table>
  )
}

function DialogExample({
  action,
  initiallyOpen = false,
}: {
  action: () => void | Promise<void>
  initiallyOpen?: boolean
}) {
  const [open, setOpen] = useState(initiallyOpen)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <ConfirmationDialog
        open={open}
        onOpenChange={setOpen}
        title="Confirm"
        description="Are you sure?"
        labels={{ confirm: 'Confirm', cancel: 'Cancel', pending: 'Working' }}
        onConfirm={action}
        onError={() => {}}
      />
    </>
  )
}

function RemovingDialogExample() {
  const [open, setOpen] = useState(false)
  const [exists, setExists] = useState(true)
  const opener = useRef<HTMLButtonElement>(null)
  const fallback = useRef<HTMLButtonElement>(null)
  const returnFocusRef = useMemo(
    () => ({
      get current() {
        return opener.current?.isConnected ? opener.current : fallback.current
      },
    }),
    [],
  )
  return (
    <>
      <button ref={fallback} type="button">
        Create
      </button>
      {exists ? (
        <button ref={opener} type="button" onClick={() => setOpen(true)}>
          Delete
        </button>
      ) : null}
      <ConfirmationDialog
        open={open}
        onOpenChange={setOpen}
        returnFocusRef={returnFocusRef}
        title="Confirm"
        description="Are you sure?"
        labels={{ confirm: 'Confirm', cancel: 'Cancel', pending: 'Working' }}
        onConfirm={() => setExists(false)}
        onError={() => {}}
      />
    </>
  )
}

function StateModalExample() {
  const [open, setOpen] = useState(false)
  const [message, setMessage] = useState('Empty')
  return (
    <>
      <StateRegion label="List" announcement={message}>
        <StateBlock
          state="empty"
          title="Empty"
          action={<button type="button">Background action</button>}
        />
      </StateRegion>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <ConfirmationDialog
        open={open}
        onOpenChange={setOpen}
        title="Confirm"
        description="Continue?"
        labels={{ confirm: 'Confirm', cancel: 'Cancel', pending: 'Working' }}
        onConfirm={() => {}}
        onError={() => {}}
      >
        <button type="button" onClick={() => setMessage('Updated')}>
          Update announcement
        </button>
      </ConfirmationDialog>
    </>
  )
}

function SegmentsExample() {
  const [value, setValue] = useState('one')
  return (
    <SegmentedControl
      label="Filter"
      value={value}
      onValueChange={setValue}
      items={[
        { value: 'one', label: 'One' },
        { value: 'two', label: 'Two' },
      ]}
    />
  )
}

it.each(['loading', 'empty', 'forbidden'] as const)('announces the %s state', (state) => {
  render(
    <>
      <StateAnnouncement>{state}</StateAnnouncement>
      <StateBlock state={state} title={state} />
    </>,
  )
  expect(screen.getByRole('status')).toHaveTextContent(state)
})

it('announces error text without exposing its action through the alert', () => {
  render(
    <StateBlock
      state="error"
      title="Error"
      description="Details"
      action={<button type="button">Retry</button>}
    />,
  )
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('Error')
  expect(alert).toHaveTextContent('Details')
  expect(within(alert).queryByRole('button')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible()
})

it('exposes only the text announcement, not a background state action, under a modal', async () => {
  const user = userEvent.setup()
  render(<StateModalExample />)
  const status = screen.getByRole('status', { name: 'List' })
  await user.click(screen.getByRole('button', { name: 'Open dialog' }))
  expect(screen.queryByRole('button', { name: 'Background action' })).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toBe(status)
  await user.click(screen.getByRole('button', { name: 'Update announcement' }))
  expect(screen.getByRole('status')).toBe(status)
  expect(status).toHaveTextContent('Updated')
})

it('sorts by keyboard and announces the new direction', async () => {
  const user = userEvent.setup()
  render(<SortExample />)
  const region = screen.getByRole('status')
  expect(screen.getByRole('columnheader')).not.toHaveAttribute('aria-sort')
  await user.tab()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('columnheader')).toHaveAttribute('aria-sort', 'ascending')
  expect(region).toHaveTextContent('Name sorted ascending')
  expect(screen.getByText('Name sorted ascending')).toBe(region)
})

it('moves focus into the dialog, cancels safely and restores focus', async () => {
  const user = userEvent.setup()
  const action = vi.fn()
  render(<DialogExample action={action} />)
  const opener = screen.getByRole('button', { name: 'Open' })
  await user.click(opener)
  const dialog = screen.getByRole('alertdialog')
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(opener).toHaveFocus()
  expect(action).not.toHaveBeenCalled()
})

it('runs confirmation only once while pending and closes on success', async () => {
  const user = userEvent.setup()
  let finish: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    finish = resolve
  })
  const action = vi.fn(() => promise)
  render(<DialogExample action={action} initiallyOpen />)
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Confirm' }))
  const working = screen.getByRole('button', { name: 'Working' })
  expect(working).toHaveAttribute('aria-disabled', 'true')
  expect(working).toHaveFocus()
  await user.click(working)
  expect(action).toHaveBeenCalledTimes(1)
  finish()
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
})

it('does not confirm on cancel or an outside press', async () => {
  const user = userEvent.setup()
  const action = vi.fn()
  render(<DialogExample action={action} />)
  const opener = screen.getByRole('button', { name: 'Open' })
  await user.click(opener)
  const overlay = document.querySelector<HTMLElement>('[data-slot="alert-dialog-overlay"]')
  if (!overlay) throw new Error('Expected the backdrop')
  await user.click(overlay)
  expect(action).not.toHaveBeenCalled()
  if (!screen.queryByRole('alertdialog')) await user.click(opener)
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(action).not.toHaveBeenCalled()
})

it('focuses the fallback after confirmation removes the opener', async () => {
  const user = userEvent.setup()
  render(<RemovingDialogExample />)
  await user.click(screen.getByRole('button', { name: 'Delete' }))
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(screen.getByRole('button', { name: 'Create' })).toHaveFocus()
})

it('signals reselect without clearing the selected segment', async () => {
  const user = userEvent.setup()
  const onReselect = vi.fn()
  const onValueChange = vi.fn()
  render(
    <SegmentedControl
      label="Filter"
      value="one"
      onValueChange={onValueChange}
      onReselect={onReselect}
      items={[
        { value: 'one', label: 'One' },
        { value: 'two', label: 'Two' },
      ]}
    />,
  )
  const one = screen.getByRole('button', { name: 'One' })
  await user.click(one)
  expect(one).toHaveAttribute('aria-pressed', 'true')
  expect(onValueChange).not.toHaveBeenCalled()
  expect(onReselect).toHaveBeenCalledWith('one')
})

it('keeps one segment selected and navigates with arrow keys', async () => {
  const user = userEvent.setup()
  render(<SegmentsExample />)
  const one = screen.getByRole('button', { name: 'One' })
  const two = screen.getByRole('button', { name: 'Two' })
  await user.click(one)
  expect(one).toHaveAttribute('aria-pressed', 'true')
  await user.keyboard('{ArrowRight}')
  expect(two).toHaveFocus()
  await user.keyboard(' ')
  expect(two).toHaveAttribute('aria-pressed', 'true')
  expect(one).toHaveAttribute('aria-pressed', 'false')
})
