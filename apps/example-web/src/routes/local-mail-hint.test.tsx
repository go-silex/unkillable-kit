import { RouterProvider } from '@tanstack/react-router'
import { fireEvent, screen } from '@testing-library/react'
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

beforeEach(() => {
  localStorage.setItem('kit.locale', 'en')
  vi.mocked(apiFetch).mockImplementation(
    createApiDispatcher()
      .on('GET', '/health', () => ({ ok: true, requestId: 'r' }) satisfies HealthResponse)
      .on('GET', '/api/me', () => {
        throw new ApiError(401, {
          error: { code: 'UNAUTHORIZED', message: 'anonymous' },
          requestId: 'r',
        })
      })
      .on('POST', '/api/auth/request-password-reset', () => ({}))
      .on('POST', '/api/auth/sign-in/magic-link', () => ({})).fetch,
  )
})

async function open(path: string) {
  const queryClient = createTestQueryClient()
  const router = createTestRouter(routeTree, path, queryClient)
  await router.load()
  renderWithAppProviders(<RouterProvider router={router} />, { queryClient })
}

describe('email request confirmation', () => {
  it('shows a neutral reset response without local email guidance', async () => {
    await open('/forgot-password')
    const email = await screen.findByLabelText('Email')
    fireEvent.change(email, { target: { value: 'person@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }))
    expect(
      await screen.findByText('If an account uses this address, a reset link has been sent to it.'),
    ).toBeTruthy()
    expect(screen.queryByText(/API log|check your email/i)).toBeNull()
  })

  it('shows a neutral magic-link response without local email guidance', async () => {
    await open('/login')
    fireEvent.click(await screen.findByRole('button', { name: 'Magic link' }))
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'person@example.com' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send magic link' }))
    expect(await screen.findByText('Request received')).toBeTruthy()
    expect(
      screen.getByText('If an account uses this address, a sign-in link has been sent to it.'),
    ).toBeTruthy()
    expect(screen.queryByText(/API log|check your email/i)).toBeNull()
  })
})
