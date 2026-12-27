import { type OfferUndo, Toaster, toast, UndoOfferProvider, useUndoOffer } from '@kit/ui'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { type ComponentProps, StrictMode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

let offerUndo: OfferUndo

function Caller() {
  offerUndo = useUndoOffer()
  return null
}

type AppProps = {
  account?: string
  organization?: string
  host?: string | null
  toaster?: ComponentProps<typeof Toaster>
}

function App({ account = 'ada', organization = 'north', host = 'main', toaster }: AppProps) {
  return (
    <StrictMode>
      <UndoOfferProvider accountId={account} organizationId={organization}>
        <Caller />
        {host && <Toaster key={host} expand {...toaster} />}
      </UndoOfferProvider>
    </StrictMode>
  )
}

/** Advances in short steps: React only commits, and Sonner only moves on, between two `act`s. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 50) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(left, 50))
    })
  }
}

async function offer(message: string, onUndo: () => void | Promise<void> = () => {}) {
  let dismiss = () => {}
  await act(async () => {
    dismiss = offerUndo(message, { label: `Undo ${message}`, onUndo })
    await vi.advanceTimersByTimeAsync(0)
  })
  return dismiss
}

const button = (message: string) => screen.getByRole('button', { name: `Undo ${message}` })

function card(message: string) {
  const element = button(message).closest<HTMLElement>('[data-sonner-toast]')
  if (!element) throw new Error('The offer has no card')
  return element
}

/** Sonner keeps a closed card for a 200 ms exit animation. */
async function expectClosed(message: string) {
  await pass(300)
  expect(screen.queryByText(message)).toBeNull()
}

function setDocumentHidden(hidden: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})

it('expires after eight active seconds without undoing', async () => {
  const onUndo = vi.fn()
  render(<App />)
  await offer('Saved', onUndo)

  await pass(7_900)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')
  await pass(200)
  await expectClosed('Saved')
  expect(onUndo).not.toHaveBeenCalled()
})

const pauses: Record<string, { start: () => void; stop: () => void }> = {
  hover: {
    start: () => fireEvent.pointerEnter(card('Saved')),
    stop: () => fireEvent.pointerLeave(card('Saved')),
  },
  focus: {
    start: () => act(() => button('Saved').focus()),
    stop: () => act(() => button('Saved').blur()),
  },
  'hidden document': {
    start: () => setDocumentHidden(true),
    stop: () => setDocumentHidden(false),
  },
}

it.each(Object.entries(pauses))('pauses on %s and resumes the remainder', async (_, reason) => {
  render(<App />)
  await offer('Saved')
  await pass(5_000)
  reason.start()
  await pass(10_000)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')

  reason.stop()
  await pass(2_900)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')
  await pass(200)
  await expectClosed('Saved')
})

it('stays paused until every overlapping reason clears', async () => {
  render(<App />)
  await offer('Saved')
  await pass(5_000)
  const reasons = Object.values(pauses)
  for (const reason of reasons) reason.start()
  for (const reason of reasons) {
    await pass(10_000)
    expect(card('Saved')).toHaveAttribute('data-removed', 'false')
    reason.stop()
  }
  await pass(2_900)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')
  await pass(200)
  await expectClosed('Saved')
})

it.each([
  ['past the visible limit', { visibleToasts: 1, expand: true }],
  ['behind a collapsed stack', { expand: false }],
])('pauses while hidden %s', async (_, toaster) => {
  render(<App toaster={toaster} />)
  await offer('Saved')
  await pass(5_000)
  let cover: string | number = ''
  await act(async () => {
    cover = toast('Newer', { duration: Number.POSITIVE_INFINITY })
    await vi.advanceTimersByTimeAsync(0)
  })
  await pass(10_000)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')

  toast.dismiss(cover)
  await pass(1_000)
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')
  await pass(3_000)
  await expectClosed('Saved')
})

it.each([
  ['past the visible limit', { visibleToasts: 1, expand: true }],
  ['behind a collapsed stack', { expand: false }],
])('ignores activation while hidden %s, then works again', async (_, toaster) => {
  const onUndo = vi.fn()
  render(<App toaster={toaster} />)
  await offer('Saved', onUndo)
  act(() => button('Saved').focus())
  let cover: string | number = ''
  await act(async () => {
    cover = toast('Newer', { duration: Number.POSITIVE_INFINITY })
    await vi.advanceTimersByTimeAsync(0)
  })
  await pass(100)
  fireEvent.click(button('Saved'))
  await pass(300)
  expect(onUndo).not.toHaveBeenCalled()
  expect(card('Saved')).toHaveAttribute('data-removed', 'false')

  toast.dismiss(cover)
  await pass(500)
  fireEvent.click(button('Saved'))
  expect(onUndo).toHaveBeenCalledTimes(1)
})

it('undoes once however often it is activated while pending', async () => {
  const onUndo = vi.fn(() => new Promise<void>(() => {}))
  render(<App />)
  await offer('Saved', onUndo)
  const undo = button('Saved')
  fireEvent.click(undo)
  fireEvent.click(undo)
  await pass(50)
  fireEvent.click(undo)
  expect(onUndo).toHaveBeenCalledTimes(1)
  await expectClosed('Saved')
})

it.each<[string, (dismiss: () => void) => void]>([
  ['the close button', () => fireEvent.click(screen.getByRole('button', { name: 'Close toast' }))],
  ['toast.dismiss', () => toast.dismiss()],
  ['the returned function', (dismiss) => dismiss()],
])('never undoes when closed by %s', async (_, close) => {
  const onUndo = vi.fn()
  render(<App toaster={{ closeButton: true }} />)
  const dismiss = await offer('Saved', onUndo)
  const undo = button('Saved')
  act(() => close(dismiss))
  await pass(50)
  fireEvent.click(undo)
  await expectClosed('Saved')
  expect(onUndo).not.toHaveBeenCalled()
})

it('keeps the time and action of each offer separate', async () => {
  const first = vi.fn()
  const second = vi.fn()
  render(<App />)
  await offer('First', first)
  await pass(4_000)
  await offer('Second', second)
  await pass(4_100)
  await expectClosed('First')

  fireEvent.click(button('Second'))
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledTimes(1)
})

it.each<[string, AppProps]>([
  ['another account', { account: 'grace' }],
  ['another Organization', { organization: 'south' }],
  ['host removal', { host: null }],
  ['host replacement', { host: 'other' }],
])('retires open and late offers on %s, also after returning', async (_, change) => {
  const onUndo = vi.fn()
  const view = render(<App />)
  await offer('Saved', onUndo)
  const undo = button('Saved')
  const beforeSave = offerUndo

  view.rerender(<App {...change} />)
  // Synchronously: neither visible nor usable before Sonner reacts.
  expect(screen.queryByRole('button', { name: 'Undo Saved' })).toBeNull()
  fireEvent.click(undo)
  act(() => void beforeSave('Late', { label: 'Undo Late', onUndo }))
  await pass(300)
  expect(screen.queryByText('Late')).toBeNull()

  view.rerender(<App />)
  act(() => void beforeSave('Late', { label: 'Undo Late', onUndo }))
  await pass(300)
  expect(screen.queryByText('Late')).toBeNull()
  expect(screen.queryByText('Saved')).toBeNull()
  expect(onUndo).not.toHaveBeenCalled()

  const current = vi.fn()
  await offer('Current', current)
  fireEvent.click(button('Current'))
  expect(current).toHaveBeenCalledTimes(1)
})

it('retires an offer that Sonner has not rendered yet', async () => {
  const view = render(<App />)
  act(() => void offerUndo('Saved', { label: 'Undo Saved', onUndo: () => {} }))
  view.rerender(<App organization="south" />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(screen.queryByRole('button', { name: 'Undo Saved' })).toBeNull()
  await expectClosed('Saved')
})

it('never shows an offer in the host of another Organization', async () => {
  const north = vi.fn()
  const south = <App organization="south" />
  const view = render(<App />)
  await offer('Saved', north)
  // A second host mounted beside the first receives Sonner's active toasts.
  const other = render(south)
  await pass(100)
  expect(other.container.querySelectorAll('[data-sonner-toast]')).toHaveLength(1)
  expect(within(other.container).queryByRole('button', { name: 'Undo Saved' })).toBeNull()

  fireEvent.click(within(view.container).getByRole('button', { name: 'Undo Saved' }))
  expect(north).toHaveBeenCalledTimes(1)
})

it('retires offers when the whole provider is keyed by scope', async () => {
  const onUndo = vi.fn()
  const view = render(<App key="north" />)
  await offer('Saved', onUndo)
  const beforeSave = offerUndo
  view.rerender(<App key="south" organization="south" />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
  expect(screen.queryByRole('button', { name: 'Undo Saved' })).toBeNull()
  act(() => void beforeSave('Late', { label: 'Undo Late', onUndo }))
  await pass(500)
  expect(screen.queryByText('Saved')).toBeNull()
  expect(screen.queryByText('Late')).toBeNull()
})

it('never takes over a toast that uses a numeric id', async () => {
  render(<App />)
  // Sonner numbers its own toasts from a counter that ignores ids given by the App.
  const next = Number(toast('Counter')) + 1
  await act(async () => {
    toast('Upload', { id: next, duration: Number.POSITIVE_INFINITY })
    await vi.advanceTimersByTimeAsync(0)
  })
  const dismiss = await offer('Saved')
  act(dismiss)
  await expectClosed('Saved')
  expect(screen.getByText('Upload')).toBeVisible()
})

it('leaves other notifications alone when the scope changes', async () => {
  const view = render(<App />)
  await act(async () => {
    toast('Export ready')
    await vi.advanceTimersByTimeAsync(0)
  })
  view.rerender(<App organization="south" />)
  await pass(300)
  expect(screen.getByText('Export ready')).toBeVisible()
})

it('requires a provider', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(() => render(<Caller />)).toThrow('UndoOfferProvider')
})
