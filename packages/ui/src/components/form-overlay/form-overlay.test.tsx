import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { createRef, Suspense, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { FormOverlay, type FormOverlayProps } from './form-overlay'

const labels = {
  submit: 'Save',
  pending: 'Saving…',
  cancel: 'Cancel',
  close: 'Close',
  discardTitle: 'Discard your draft?',
  discardDescription: 'Changes will be lost.',
  discardConfirm: 'Discard',
  discardKeep: 'Keep editing',
}

function Example({
  invalidTitle,
  ...props
}: Partial<FormOverlayProps> & { invalidTitle?: boolean }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Create
      </button>
      <FormOverlay
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setDraft('')
        }}
        title="New object"
        description="Create without leaving the list."
        dirty={draft !== ''}
        onSubmit={() => {}}
        labels={labels}
        {...props}
      >
        <label>
          Title
          <input
            name="title"
            aria-invalid={invalidTitle || undefined}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
      </FormOverlay>
    </>
  )
}

async function setup(props: Partial<FormOverlayProps> = {}) {
  const user = userEvent.setup()
  render(<Example {...props} />)
  const opener = screen.getByRole('button', { name: 'Create' })
  await user.click(opener)
  return { user, opener, field: screen.getByRole('textbox', { name: 'Title' }) }
}

type Exit = 'Escape' | 'Close' | 'Cancel' | 'backdrop'

async function dismiss(user: UserEvent, exit: Exit) {
  if (exit === 'Escape') return user.keyboard('{Escape}')
  if (exit === 'backdrop') {
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"], [data-slot="sheet-overlay"]',
    )
    if (!backdrop) throw new Error('Expected the modal backdrop')
    return user.click(backdrop)
  }
  return user.click(screen.getByRole('button', { name: exit }))
}

it.each(['dialog', 'sheet'] as const)(
  '%s names and describes the modal, focusing the first field',
  async (variant) => {
    const { field } = await setup({ variant })
    expect(screen.getByRole('dialog', { name: 'New object' })).toHaveAccessibleDescription(
      'Create without leaving the list.',
    )
    expect(field).toHaveFocus()
  },
)

it.each(['Escape', 'Close', 'Cancel', 'backdrop'] as const)(
  'closes a clean form via %s and returns focus',
  async (exit) => {
    const { user, opener } = await setup()
    await dismiss(user, exit)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(opener).toHaveFocus()
  },
)

it.each(['Escape', 'Close', 'Cancel', 'backdrop'] as const)(
  'confirms a dirty dismissal via %s without losing the draft on Keep',
  async (exit) => {
    const { user, field, opener } = await setup()
    await user.type(field, 'Keep me')
    await dismiss(user, exit)
    expect(screen.getByRole('alertdialog', { name: labels.discardTitle })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: labels.discardKeep }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(field).toHaveValue('Keep me')
    await dismiss(user, exit)
    await user.click(screen.getByRole('button', { name: labels.discardConfirm }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(opener).toHaveFocus()
  },
)

it('uses the caller’s discard confirmation instead of its own', async () => {
  const confirmDiscard = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const { user, field } = await setup({ confirmDiscard })
  await user.type(field, 'Draft')
  await dismiss(user, 'Cancel')
  expect(field).toHaveValue('Draft')
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  await dismiss(user, 'Escape')
  expect(confirmDiscard).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('refuses every exit and duplicate submit until the native submit settles', async () => {
  const completions: Array<() => void> = []
  let submittedTitle: FormDataEntryValue | null = null
  const onSubmit = vi.fn(async (event: Parameters<FormOverlayProps['onSubmit']>[0]) => {
    const form = event.currentTarget
    await new Promise<void>((resolve) => completions.push(resolve))
    submittedTitle = new FormData(form).get('title')
  })
  const { user, field } = await setup({ onSubmit })
  await user.type(field, 'Draft{Enter}')
  const submit = screen.getByRole('button', { name: labels.pending })
  expect(submit).toBeDisabled()
  expect(field.closest('[inert]')).not.toBeNull()
  expect(screen.getByRole('dialog')).toHaveFocus()
  const form = submit.closest('form')
  if (!form) throw new Error('Expected a native form')
  fireEvent.submit(form)
  for (const exit of ['Escape', 'Close', 'Cancel', 'backdrop'] as const) {
    await dismiss(user, exit)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  }
  expect(onSubmit).toHaveBeenCalledTimes(1)
  const [complete] = completions
  if (!complete) throw new Error('Expected a pending submission')
  complete()
  await waitFor(() => expect(screen.getByRole('button', { name: labels.submit })).toBeEnabled())
  expect(submittedTitle).toBe('Draft')
  expect(field).toHaveValue('Draft')
  expect(field).toHaveFocus()
})

it('announces a form-level refusal without removing the draft or disabling retry', async () => {
  const { user, field } = await setup({ error: 'This title already exists.' })
  await user.type(field, 'Duplicate')
  expect(screen.getByRole('alert')).toHaveTextContent('This title already exists.')
  expect(field).toHaveValue('Duplicate')
  expect(screen.getByRole('button', { name: labels.submit })).toBeEnabled()
})

it('submits without triggering the enclosing React form', async () => {
  const user = userEvent.setup()
  const parentSubmit = vi.fn()
  const overlaySubmit = vi.fn()
  render(
    <form onSubmit={parentSubmit}>
      <Example onSubmit={overlaySubmit} />
    </form>,
  )
  await user.click(screen.getByRole('button', { name: 'Create' }))
  await user.click(screen.getByRole('button', { name: labels.submit }))
  expect(overlaySubmit).toHaveBeenCalledTimes(1)
  expect(parentSubmit).not.toHaveBeenCalled()
})

it.each(['FormOverlay', 'Dialog'] as const)(
  'does not save the parent when the nested %s form submits',
  async (variant) => {
    const user = userEvent.setup()
    const outerSubmit = vi.fn()
    const innerSubmit = vi.fn()
    render(
      <FormOverlay
        open
        onOpenChange={() => {}}
        title="Parent"
        labels={labels}
        onSubmit={outerSubmit}
      >
        {variant === 'FormOverlay' ? (
          <Example open title="Child" onSubmit={innerSubmit} />
        ) : (
          <Dialog open>
            <DialogContent>
              <DialogTitle>Child</DialogTitle>
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  innerSubmit()
                }}
              >
                <button type="submit">Save</button>
              </form>
            </DialogContent>
          </Dialog>
        )}
      </FormOverlay>,
    )
    const child = screen.getByRole('dialog', { name: 'Child' })
    await user.click(within(child).getByRole('button', { name: 'Save' }))
    expect(innerSubmit).toHaveBeenCalledTimes(1)
    expect(outerSubmit).not.toHaveBeenCalled()
  },
)

it('does not close a replacement draft when the old confirmation settles', async () => {
  const user = userEvent.setup()
  const confirmations: Array<(confirmed: boolean) => void> = []
  const confirmDiscard = vi.fn(() => new Promise<boolean>((resolve) => confirmations.push(resolve)))
  const onOpenChange = vi.fn()
  const { rerender } = render(
    <Example key="old" open dirty confirmDiscard={confirmDiscard} onOpenChange={onOpenChange} />,
  )
  await dismiss(user, 'Cancel')
  expect(confirmDiscard).toHaveBeenCalledTimes(1)
  rerender(<Example key="new" open title="Replacement" onOpenChange={onOpenChange} />)
  await act(async () => confirmations[0](true))
  expect(onOpenChange).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Replacement' })).toBeInTheDocument()
})

it('ignores a submit event while the closed overlay is still animating out', () => {
  const onSubmit = vi.fn()
  const { rerender } = render(<Example open onSubmit={onSubmit} />)
  const popup = screen.getByRole('dialog')
  const form = screen.getByRole('button', { name: labels.submit }).closest('form')
  if (!form) throw new Error('Expected a native form')
  // JSDOM has no Web Animations API. Keep the popup mounted until the first animation frame.
  Object.defineProperty(popup, 'getAnimations', { value: () => [] })

  rerender(<Example open={false} onSubmit={onSubmit} />)
  expect(form).toBeInTheDocument()
  expect(popup).toHaveAttribute('inert')
  fireEvent.submit(form)
  expect(onSubmit).not.toHaveBeenCalled()
})

it('only the current submission can unlock a reopened overlay', async () => {
  const user = userEvent.setup()
  const completions: Array<() => void> = []
  const onSubmit = vi.fn(() => new Promise<void>((resolve) => completions.push(resolve)))
  const { rerender } = render(<Example open onSubmit={onSubmit} />)
  await user.click(screen.getByRole('button', { name: labels.submit }))
  rerender(<Example open={false} onSubmit={onSubmit} />)
  rerender(<Example open onSubmit={onSubmit} />)
  await user.click(screen.getByRole('button', { name: labels.submit }))

  expect(completions).toHaveLength(2)
  const [finishOld, finishCurrent] = completions
  await act(async () => finishOld())
  expect(screen.getByRole('button', { name: labels.pending })).toBeDisabled()
  await dismiss(user, 'Escape')
  expect(screen.getByRole('dialog')).toBeInTheDocument()
  await act(async () => finishCurrent())
  expect(screen.getByRole('button', { name: labels.submit })).toBeEnabled()
})

it('returns focus to the supplied trigger even when it did not receive focus on open', async () => {
  const user = userEvent.setup()
  const returnFocusRef = createRef<HTMLButtonElement>()
  render(
    <>
      <button type="button" ref={returnFocusRef}>
        Unfocused trigger
      </button>
      <Example returnFocusRef={returnFocusRef} />
    </>,
  )
  const trigger = screen.getByRole('button', { name: 'Unfocused trigger' })
  fireEvent.click(screen.getByRole('button', { name: 'Create' }))
  expect(trigger).not.toHaveFocus()
  await dismiss(user, 'Cancel')
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('focuses the invalid field instead of the previously focused Save button after refusal', async () => {
  const user = userEvent.setup()
  const completions: Array<() => void> = []
  const onSubmit = vi.fn(() => new Promise<void>((resolve) => completions.push(resolve)))
  const { rerender } = render(<Example open onSubmit={onSubmit} />)
  await user.click(screen.getByRole('button', { name: labels.submit }))
  expect(screen.getByRole('dialog')).toHaveFocus()
  rerender(<Example open onSubmit={onSubmit} invalidTitle />)
  await act(async () => completions[0]())
  expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus()
})

it.each(['dialog', 'sheet'] as const)(
  '%s mounts with its discard prompt in the given shadow root and refocuses a refused field',
  async (variant) => {
    const host = document.createElement('div')
    const container = document.createElement('div')
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.append(container)
    document.body.append(host)
    try {
      const completions: Array<() => void> = []
      const onSubmit = () => new Promise<void>((resolve) => completions.push(resolve))
      const props = { open: true, variant, onSubmit } as const
      const view = within(container)
      const { rerender } = render(<Example {...props} container={null} />)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

      rerender(<Example {...props} container={container} />)
      const field = await view.findByRole('textbox', { name: 'Title' })
      fireEvent.change(field, { target: { value: 'Draft' } })
      fireEvent.click(view.getByRole('button', { name: labels.submit }))
      rerender(<Example {...props} container={container} invalidTitle />)
      await act(async () => completions[0]())
      expect(shadow.activeElement).toBe(field)

      fireEvent.click(view.getByRole('button', { name: labels.cancel }))
      expect(view.getByRole('alertdialog', { name: labels.discardTitle })).toBeInTheDocument()
    } finally {
      host.remove()
    }
  },
)

it.each(['dialog', 'sheet'] as const)(
  'identifies the %s popup and backdrop, and its discard prompt without a second backdrop',
  async (variant) => {
    const { user, field } = await setup({ variant })
    await user.type(field, 'Draft')
    await dismiss(user, 'Cancel')
    const identified = (attribute: string) =>
      Array.from(document.querySelectorAll(`[${attribute}]`), (element) => [
        element.getAttribute('data-slot'),
        element.getAttribute(attribute),
      ])
    expect(identified('data-form-overlay')).toEqual([
      [`${variant}-overlay`, variant],
      [`${variant}-content`, variant],
    ])
    expect(identified('data-confirmation-prompt')).toEqual([
      ['alert-dialog-content', 'destructive'],
    ])
    expect(document.querySelector('[data-slot="alert-dialog-overlay"]')).not.toBeInTheDocument()
  },
)

it('focuses a refused field when its container arrived during the save', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  try {
    const { rerender } = render(<Example open pending container={null} />)
    rerender(<Example open pending container={container} />)
    await screen.findByRole('dialog')
    rerender(<Example open container={container} invalidTitle />)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus())
  } finally {
    container.remove()
  }
})

function Suspend({ until }: { until?: Promise<never> }) {
  if (until !== undefined) throw until
  return null
}

it('unlocks a submission that settles while Suspense hides the open draft', async () => {
  const user = userEvent.setup()
  const suspended = new Promise<never>(() => {})
  const completions: Array<() => void> = []
  const onSubmit = vi.fn(() => new Promise<void>((resolve) => completions.push(resolve)))

  const tree = (hidden: boolean) => (
    <Suspense fallback={<p>Temporarily hidden</p>}>
      <Example open onSubmit={onSubmit} />
      <Suspend until={hidden ? suspended : undefined} />
    </Suspense>
  )
  const { rerender } = render(tree(false))
  await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Draft{Enter}')
  rerender(tree(true))
  expect(screen.getByText('Temporarily hidden')).toBeInTheDocument()
  await act(async () => completions[0]())
  rerender(tree(false))
  expect(screen.getByRole('button', { name: labels.submit })).toBeEnabled()
  expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Draft')
})

it('ignores a Discard click during the Keep editing exit animation', async () => {
  const { user, field } = await setup()
  await user.type(field, 'Draft')
  await dismiss(user, 'Cancel')
  const alert = screen.getByRole('alertdialog')
  const discard = screen.getByRole('button', { name: labels.discardConfirm })
  Object.defineProperty(alert, 'getAnimations', { value: () => [] })

  fireEvent.click(screen.getByRole('button', { name: labels.discardKeep }))
  expect(discard).toBeInTheDocument()
  expect(alert).toHaveAttribute('inert')
  fireEvent.click(discard)
  expect(field).toHaveValue('Draft')
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})

it.each([labels.discardKeep, labels.discardConfirm])(
  'keeps focus on %s when pending starts and finishes behind the discard prompt',
  async (label) => {
    const user = userEvent.setup()
    const { rerender } = render(<Example open />)
    await user.type(screen.getByRole('textbox', { name: 'Title' }), 'Draft')
    await dismiss(user, 'Cancel')
    if (label === labels.discardConfirm) await user.tab()
    const control = screen.getByRole('button', { name: label })
    expect(control).toHaveFocus()

    rerender(<Example open pending />)
    expect(control).toHaveFocus()
    if (label === labels.discardConfirm) {
      expect(control).not.toBeDisabled()
      expect(control).toHaveAttribute('aria-disabled', 'true')
      await user.keyboard('{Enter}')
      expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    }
    rerender(<Example open pending={false} />)
    expect(control).toHaveFocus()
  },
)
