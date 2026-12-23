import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet'
import {
  ConfirmationDialog,
  ConfirmationPrompt,
  type ConfirmationPromptProps,
} from './confirmation-dialog'

const labels = { confirm: 'Confirm', cancel: 'Cancel', pending: 'Working' }

function PromptExample(props: Partial<ConfirmationPromptProps>) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <ConfirmationPrompt
        open={open}
        onOpenChange={setOpen}
        title="Apply changes?"
        description="This affects everyone."
        labels={labels}
        onConfirm={() => {}}
        {...props}
      />
    </>
  )
}

async function openPrompt(props: Partial<ConfirmationPromptProps> = {}) {
  const user = userEvent.setup()
  const { rerender } = render(<PromptExample {...props} />)
  const opener = screen.getByRole('button', { name: 'Open' })
  await user.click(opener)
  const dialog = screen.getByRole('alertdialog', { name: 'Apply changes?' })
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
  return {
    user,
    opener,
    dialog,
    update: (next: Partial<ConfirmationPromptProps>) => rerender(<PromptExample {...next} />),
  }
}

it.each([
  { props: {}, focused: 'Cancel' },
  { props: { destructive: false }, focused: 'Confirm' },
  { props: { destructive: false, pending: true, dismissWhilePending: true }, focused: 'Cancel' },
  { props: { pending: true }, focused: 'Working' },
])('focuses $focused first with $props', async ({ props, focused }) => {
  await openPrompt(props)
  expect(screen.getByRole('button', { name: focused })).toHaveFocus()
})

it('leaves closing to the caller, which can show the result in place', async () => {
  const onConfirm = vi.fn()
  const { user, dialog, update } = await openPrompt({ onConfirm })
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  expect(onConfirm).toHaveBeenCalledTimes(1)
  update({ onConfirm, children: <p>Changes applied</p> })
  expect(within(dialog).getByText('Changes applied')).toBeVisible()
})

it('keeps focus on the pending action, ignores activation and exits, then allows a retry', async () => {
  const onConfirm = vi.fn()
  const { user, dialog, update } = await openPrompt({ onConfirm })
  const confirm = screen.getByRole('button', { name: 'Confirm' })
  await user.click(confirm)
  update({ onConfirm, pending: true })
  expect(confirm).toHaveFocus()
  expect(confirm).toHaveAttribute('aria-disabled', 'true')

  await user.click(confirm)
  await user.keyboard('{Enter}')
  await user.keyboard(' ')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  await user.keyboard('{Escape}')
  expect(onConfirm).toHaveBeenCalledTimes(1)
  expect(dialog).toBeInTheDocument()

  update({ onConfirm, pending: false })
  confirm.focus()
  await user.keyboard('{Enter}')
  expect(onConfirm).toHaveBeenCalledTimes(2)
})

function AsyncCallerExample({ action }: { action: () => Promise<void> }) {
  const [pending, setPending] = useState(false)
  const [done, setDone] = useState(false)
  return (
    <ConfirmationPrompt
      open
      onOpenChange={() => {}}
      title="Apply changes?"
      description="This affects everyone."
      labels={labels}
      pending={pending}
      onConfirm={async () => {
        setPending(true)
        await action()
        setPending(false)
        setDone(true)
      }}
    >
      {done && <p>Changes applied</p>}
    </ConfirmationPrompt>
  )
}

it('runs a controlled async action once under repeated Enter and stays open on success', async () => {
  const user = userEvent.setup()
  const { runs, onConfirm: action } = deferredActions()
  render(<AsyncCallerExample action={action} />)
  const confirm = screen.getByRole('button', { name: 'Confirm' })
  await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
  await user.tab()
  await user.keyboard('{Enter}{Enter}{Enter}')
  expect(action).toHaveBeenCalledTimes(1)
  expect(confirm).toHaveFocus()
  expect(confirm).toHaveAttribute('aria-disabled', 'true')

  await act(async () => runs[0].resolve())
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Changes applied')
  expect(confirm).toHaveFocus()
  expect(confirm).not.toHaveAttribute('aria-disabled', 'true')
})

it.each([
  { destructive: true, tone: 'destructive' },
  { destructive: false, tone: 'default' },
])('identifies a $tone prompt on its popup and backdrop', async ({ destructive, tone }) => {
  const { dialog } = await openPrompt({ destructive })
  expect(dialog).toHaveAttribute('data-confirmation-prompt', tone)
  expect(document.querySelector('[data-slot="alert-dialog-overlay"]')).toHaveAttribute(
    'data-confirmation-prompt',
    tone,
  )
})

it.each(['Cancel', 'Escape'])('can be left via %s while pending when allowed', async (exit) => {
  const { user, opener } = await openPrompt({ pending: true, dismissWhilePending: true })
  if (exit === 'Escape') await user.keyboard('{Escape}')
  else await user.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(opener).toHaveFocus()
})

it('keeps focus on Cancel when the wait starts from it, without letting it close', async () => {
  const { user, dialog, update } = await openPrompt()
  const cancel = screen.getByRole('button', { name: 'Cancel' })
  update({ pending: true })
  expect(cancel).toHaveFocus()
  expect(cancel).toHaveAttribute('aria-disabled', 'true')
  await user.keyboard('{Enter}')
  await user.keyboard(' ')
  expect(dialog).toBeInTheDocument()
  expect(cancel).toHaveFocus()
})

it('waits for its container, then works inside a shadow root and returns focus', async () => {
  const host = document.createElement('div')
  const container = document.createElement('div')
  const shadow = host.attachShadow({ mode: 'open' })
  shadow.append(container)
  document.body.append(host)
  try {
    const user = userEvent.setup()
    const { rerender } = render(<PromptExample container={null} />)
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()

    rerender(<PromptExample container={container} />)
    const cancel = await within(container).findByRole('button', { name: 'Cancel' })
    await waitFor(() => expect(shadow.activeElement).toBe(cancel))
    fireEvent.click(cancel)
    await waitFor(() => expect(within(container).queryByRole('alertdialog')).toBeNull())
    expect(opener).toHaveFocus()
  } finally {
    host.remove()
  }
})

it.each([
  { parent: 'dialog', Root: Dialog, Content: DialogContent, Title: DialogTitle },
  { parent: 'sheet', Root: Sheet, Content: SheetContent, Title: SheetTitle },
])('stays exposed inside a $parent, whatever container it receives', async (overlay) => {
  const { Root, Content, Title } = overlay
  const outside = document.createElement('div')
  document.body.append(outside)
  try {
    const user = userEvent.setup()
    render(
      <Root open>
        <Content>
          <Title>Parent</Title>
          <PromptExample container={outside} />
        </Content>
      </Root>,
    )
    expect(outside).toHaveAttribute('aria-hidden', 'true')
    await user.click(screen.getByRole('button', { name: 'Open' }))
    const prompt = await screen.findByRole('alertdialog', { name: 'Apply changes?' })
    expect(prompt.closest('[aria-hidden="true"]')).toBeNull()
    expect(outside).toBeEmptyDOMElement()
  } finally {
    outside.remove()
  }
})

function deferredActions() {
  const runs: Array<{ resolve: () => void; reject: (error: unknown) => void }> = []
  const onConfirm = vi.fn(
    () => new Promise<void>((resolve, reject) => runs.push({ resolve, reject })),
  )
  return { runs, onConfirm }
}

it('reports a refused action and stays open for a retry', async () => {
  const user = userEvent.setup()
  const { runs, onConfirm } = deferredActions()
  const onError = vi.fn()
  const onOpenChange = vi.fn()
  render(
    <ConfirmationDialog
      open
      onOpenChange={onOpenChange}
      title="Delete?"
      description="This cannot be undone."
      labels={labels}
      onConfirm={onConfirm}
      onError={onError}
    />,
  )
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  const refusal = new Error('refused')
  await act(async () => runs[0].reject(refusal))
  expect(onError).toHaveBeenCalledExactlyOnceWith(refusal)
  expect(onOpenChange).not.toHaveBeenCalled()
  const confirm = screen.getByRole('button', { name: 'Confirm' })
  expect(confirm).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(onConfirm).toHaveBeenCalledTimes(2)
})

it.each(['reopened', 'remounted'])(
  'does not let an earlier action close or unlock a %s dialog',
  async (replacement) => {
    const user = userEvent.setup()
    const { runs, onConfirm } = deferredActions()
    const onOpenChange = vi.fn()
    const dialog = (open: boolean, key: string) => (
      <ConfirmationDialog
        key={key}
        open={open}
        onOpenChange={onOpenChange}
        title="Delete?"
        description="This cannot be undone."
        labels={labels}
        onConfirm={onConfirm}
        onError={() => {}}
      />
    )
    const { rerender } = render(dialog(true, 'first'))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    if (replacement === 'reopened') {
      rerender(dialog(false, 'first'))
      rerender(dialog(true, 'first'))
    } else {
      rerender(dialog(true, 'second'))
    }
    await user.click(await screen.findByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledTimes(2)

    await act(async () => runs[0].resolve())
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Working' })).toHaveAttribute('aria-disabled', 'true')

    await act(async () => runs[1].resolve())
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  },
)

it('still reports a failure that arrives after its dialog closed', async () => {
  const user = userEvent.setup()
  const { runs, onConfirm } = deferredActions()
  const onError = vi.fn()
  const dialog = (open: boolean) => (
    <ConfirmationDialog
      open={open}
      onOpenChange={() => {}}
      title="Delete?"
      description="This cannot be undone."
      labels={labels}
      onConfirm={onConfirm}
      onError={onError}
    />
  )
  const { rerender } = render(dialog(true))
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  rerender(dialog(false))
  const refusal = new Error('refused')
  await act(async () => runs[0].reject(refusal))
  expect(onError).toHaveBeenCalledExactlyOnceWith(refusal)
})
