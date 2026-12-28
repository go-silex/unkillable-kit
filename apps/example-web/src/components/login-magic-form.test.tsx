import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../lib/api'
import { en } from '../messages/en'
import { createApiDispatcher } from '../test/api-mock'
import { renderWithAppProviders } from '../test/render'
import { LoginMagicForm } from './login-magic-form'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api')
  return {
    ...actual,
    apiFetch: vi.fn(),
  }
})

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    message: vi.fn(),
  },
}))

const fetchMock = vi.mocked(apiFetch)
const submitName = /Send magic link|Envoyer le lien/

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
})

afterEach(() => {
  fetchMock.mockReset()
  vi.mocked(toast.error).mockReset()
  vi.mocked(toast.message).mockReset()
})

function mockMagic(handler: () => unknown | Promise<unknown>): void {
  fetchMock.mockImplementation(
    createApiDispatcher().on('POST', '/api/auth/sign-in/magic-link', handler).fetch,
  )
}

async function submitValidEmail(email = 'walker@kit.local') {
  const user = userEvent.setup()
  const input = screen.getByPlaceholderText('m@example.com')
  await user.clear(input)
  await user.type(input, email)
  await user.click(screen.getByRole('button', { name: submitName }))
  // Flush onSubmit: fetch must run, then isSubmitting must drop (else onSent assert is racy).
  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalled()
  })
  await waitFor(() => {
    expect(screen.getByRole('button', { name: submitName })).toBeEnabled()
  })
}

function postedMagicBody(): { email?: string; callbackURL?: string } {
  const post = fetchMock.mock.calls.find(([url]) => String(url) === '/api/auth/sign-in/magic-link')
  expect(post).toBeTruthy()
  const init = post?.[1] as { body?: string } | undefined
  return JSON.parse(init?.body ?? '{}') as { email?: string; callbackURL?: string }
}

describe('LoginMagicForm', () => {
  it('does not call onSent or show magicSentTitle on empty-body HTTP 500', async () => {
    const onSent = vi.fn()
    // Walk wire: empty-body BA error, not a kit ApiError(INTERNAL_ERROR) envelope.
    mockMagic(() => {
      throw new Error('HTTP 500')
    })
    renderWithAppProviders(<LoginMagicForm next={undefined} onSent={onSent} />)

    await submitValidEmail()

    expect(onSent).not.toHaveBeenCalled()
    expect(toast.message).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(en.error, { description: en.errInternal })
  })

  it('calls onSent and shows magicSentTitle on 2xx', async () => {
    const onSent = vi.fn()
    mockMagic(() => ({}))
    renderWithAppProviders(<LoginMagicForm next={undefined} onSent={onSent} />)

    await submitValidEmail()

    expect(onSent).toHaveBeenCalledTimes(1)
    expect(toast.message).toHaveBeenCalledWith('Request received', {
      description: 'If an account uses this address, a sign-in link has been sent to it.',
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('does not call onSent when apiFetch rejects Error(HTTP 429)', async () => {
    const onSent = vi.fn()
    mockMagic(() => {
      throw new Error('HTTP 429')
    })
    renderWithAppProviders(<LoginMagicForm next={undefined} onSent={onSent} />)

    await submitValidEmail()

    expect(onSent).not.toHaveBeenCalled()
    expect(toast.message).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })

  it('POSTs same-origin /app when next is undefined', async () => {
    mockMagic(() => ({}))
    renderWithAppProviders(<LoginMagicForm next={undefined} onSent={vi.fn()} />)
    await submitValidEmail()
    expect(postedMagicBody().callbackURL).toBe(`${window.location.origin}/app`)
  })

  it('POSTs allowlisted next as same-origin callbackURL', async () => {
    mockMagic(() => ({}))
    renderWithAppProviders(<LoginMagicForm next="/app/orgs/x" onSent={vi.fn()} />)
    await submitValidEmail()
    expect(postedMagicBody().callbackURL).toBe(`${window.location.origin}/app/orgs/x`)
  })

  it('drops https://evil.test next and POSTs /app', async () => {
    mockMagic(() => ({}))
    renderWithAppProviders(<LoginMagicForm next="https://evil.test" onSent={vi.fn()} />)
    await submitValidEmail()
    const callbackURL = postedMagicBody().callbackURL
    expect(callbackURL).toBe(`${window.location.origin}/app`)
  })
})
