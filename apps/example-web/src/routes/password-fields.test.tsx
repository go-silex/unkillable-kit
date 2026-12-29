import { RouterProvider } from '@tanstack/react-router'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ApiModule from '../lib/api'
import { ApiError, apiFetch } from '../lib/api'
import type { HealthResponse } from '../lib/health'
import { routeTree } from '../routeTree'
import { createApiDispatcher } from '../test/api-mock'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'

vi.mock('../lib/api', async () => {
  const actual = await vi.importActual<typeof ApiModule>('../lib/api')
  return { ...actual, apiFetch: vi.fn() }
})

const unauthenticated = new ApiError(401, {
  error: { code: 'UNAUTHORIZED', message: 'anonymous' },
  requestId: 'r',
})

async function renderRoute(path: string, queryClient = createTestQueryClient()) {
  const router = createTestRouter(routeTree, path, queryClient)
  await router.load()
  const { container } = renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
  await waitFor(() => expect(container.querySelector('input[name="password"]')).toBeInTheDocument())
  return container
}

const sample = '12345678'

function checkValueAttribute(input: HTMLInputElement) {
  const toggle = input.closest('[data-slot="field"]')!.querySelector('button')!
  expect(input.getAttribute('value')).toBeNull()
  fireEvent.change(input, { target: { value: sample } })
  expect(input.getAttribute('value')).toBeNull()
  fireEvent.click(toggle)
  expect(input).toHaveAttribute('type', 'text')
  expect(input.getAttribute('value')).toBeNull()
  fireEvent.click(toggle)
  expect(input).toHaveAttribute('type', 'password')
  expect(input.getAttribute('value')).toBeNull()
}

describe('password route fields', () => {
  beforeEach(() => {
    vi.mocked(apiFetch)
      .mockReset()
      .mockImplementation(
        createApiDispatcher()
          .on(
            'GET',
            '/health',
            () => ({ allowPublicSignup: true, ok: true, requestId: 'r' }) satisfies HealthResponse,
          )
          .on('GET', '/api/me', () => {
            throw unauthenticated
          }).fetch,
      )
  })

  it('posts login credentials and shows a generic error on refusal', async () => {
    const fetch = vi.mocked(apiFetch)
    const prior = fetch.getMockImplementation()!
    fetch.mockImplementation((path, init) => {
      if (path === '/api/auth/sign-in/email') throw unauthenticated
      return prior(path, init)
    })
    const container = await renderRoute('/login')
    const email = container.querySelector<HTMLInputElement>('input[type="email"]')!
    const password = container.querySelector<HTMLInputElement>('input[name="password"]')!
    fireEvent.change(email, { target: { value: 'person@example.com' } })
    fireEvent.change(password, { target: { value: sample } })
    fireEvent.submit(password.closest('form')!)
    await screen.findByText(/Invalid email or password|E-mail ou mot de passe incorrect/)
    expect(fetch).toHaveBeenCalledWith(
      '/api/auth/sign-in/email',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'person@example.com', password: sample }),
      }),
    )
  })

  for (const status of [401, 500]) {
    it(`retries sign-up only on unauthorized profile response (${status})`, async () => {
      const fetch = vi.mocked(apiFetch)
      let signedUp = false
      let firstRead: { cache: unknown } | undefined
      const queryClient = createTestQueryClient()
      const responseError =
        status === 401
          ? unauthenticated
          : new ApiError(500, {
              error: { code: 'INTERNAL_ERROR', message: 'failure' },
              requestId: 'r',
            })
      fetch.mockImplementation(
        createApiDispatcher()
          .on(
            'GET',
            '/health',
            () => ({ allowPublicSignup: true, ok: true, requestId: 'r' }) satisfies HealthResponse,
          )
          .on('POST', '/api/auth/sign-up/email', () => {
            signedUp = true
            return {}
          })
          .on('POST', '/api/auth/sign-in/email', () => ({}))
          .on('GET', '/api/me', () => {
            if (signedUp && !firstRead)
              firstRead = { cache: queryClient.getQueryData(['protected']) }
            throw signedUp ? responseError : unauthenticated
          }).fetch,
      )
      const container = await renderRoute('/sign-up', queryClient)
      queryClient.setQueryData(['protected'], 'old principal')
      const input = (selector: string) => container.querySelector<HTMLInputElement>(selector)!
      fireEvent.change(input('input[autocomplete="name"]'), { target: { value: 'Person' } })
      fireEvent.change(input('input[type="email"]'), { target: { value: 'person@example.com' } })
      fireEvent.change(input('input[name="password"]'), { target: { value: sample } })
      fireEvent.change(input('input[name="confirm"]'), { target: { value: sample } })
      fireEvent.submit(input('input[name="password"]').closest('form')!)
      await waitFor(() => expect(firstRead).toEqual({ cache: undefined }))
      expect(fetch).toHaveBeenCalledWith(
        '/api/auth/sign-up/email',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'person@example.com', password: sample, name: 'Person' }),
        }),
      )
      if (status === 401) {
        await waitFor(() =>
          expect(fetch).toHaveBeenCalledWith(
            '/api/auth/sign-in/email',
            expect.objectContaining({
              method: 'POST',
              body: JSON.stringify({ email: 'person@example.com', password: sample }),
            }),
          ),
        )
      } else {
        await screen.findByText(
          /Internal error — try again later|Erreur interne — réessayez plus tard/,
        )
        expect(fetch.mock.calls.some(([path]) => path === '/api/auth/sign-in/email')).toBe(false)
      }
    })
  }

  for (const [path, autocomplete] of [
    ['/login', 'current-password'],
    ['/sign-up', 'new-password'],
  ] as const) {
    it(`${path} preserves password autocomplete and validation associations`, async () => {
      const container = await renderRoute(path)
      const input = container.querySelector<HTMLInputElement>('input[name="password"]')!
      checkValueAttribute(input)
      fireEvent.change(input, { target: { value: '' } })
      expect(input).toHaveValue('')
      expect(input).toHaveAttribute('autocomplete', autocomplete)
      expect(input).toHaveAccessibleName()
      expect(input).not.toHaveAttribute('aria-invalid')
      fireEvent.submit(input.closest('form')!)
      await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'))
      expect(input).toHaveAttribute('aria-describedby', 'password-error')
      expect(document.getElementById('password-error')).toHaveTextContent(/\S/)
      expect(input.closest('[data-slot="field"]')).not.toHaveAttribute('data-invalid')
      if (path === '/sign-up') {
        const confirm = container.querySelector<HTMLInputElement>('input[name="confirm"]')!
        expect(confirm).toHaveAttribute('autocomplete', 'new-password')
        checkValueAttribute(confirm)
      } else {
        expect(container.querySelector('input[type="email"]')).toHaveAttribute(
          'autocomplete',
          'username',
        )
      }
    })
  }
})
