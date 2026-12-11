import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { describe, expect, it, vi } from 'vitest'
import { configureImpersonation, refreshImpersonation } from '../lib/impersonation'
import { createAppQueryClient } from '../lib/query-client'
import { routeTree } from '../routeTree'
import { createMe } from '../test/factories'
import { createTestRouter, renderWithAppProviders } from '../test/render'

describe('password sign-in session', () => {
  async function signInAfterFocus(startingState: 'cold anonymous' | 'expiry to login') {
    localStorage.setItem('kit.locale', 'en')
    const queryClient = createAppQueryClient()
    const expiredSession = startingState === 'expiry to login'
    const router = createTestRouter(
      routeTree,
      expiredSession ? '/app/items' : '/login',
      queryClient,
    )
    let releasePassword!: (response: Response) => void
    const passwordResponse = new Promise<Response>((resolve) => {
      releasePassword = resolve
    })
    let signedIn = expiredSession
    let anonymousReads = 0
    let rejectedItems = 0
    const fetch = vi.fn(async (url: string) => {
      const path = new URL(url, window.location.origin).pathname
      switch (path) {
        case '/api/auth/sign-in/email':
          return passwordResponse
        case '/api/me':
          if (signedIn) return Response.json(createMe())
          anonymousReads += 1
          return Response.json(
            { error: { code: 'UNAUTHORIZED', message: 'anonymous' }, requestId: 'r' },
            { status: 401 },
          )
        case '/health':
          return Response.json({ ok: true, requestId: 'r' })
        case '/api/notes':
          return Response.json({ notes: [] })
        case '/api/items':
          if (!signedIn) {
            rejectedItems += 1
            return Response.json(
              { error: { code: 'UNAUTHORIZED', message: 'anonymous' }, requestId: 'r' },
              { status: 401 },
            )
          }
          return Response.json({
            items: [{ id: 'i1', code: 'A', label: 'Private item', description: '', active: true }],
          })
        default:
          throw new Error(`Unexpected request: ${path}`)
      }
    })
    vi.stubGlobal('fetch', fetch)
    configureImpersonation(queryClient, () => router.invalidate())
    await router.load()
    const { container } = renderWithAppProviders(<RouterProvider router={router} />, {
      queryClient,
    })
    if (expiredSession) {
      expect(await screen.findByText('Private item')).toBeVisible()
      signedIn = false
      await act(() => queryClient.refetchQueries({ queryKey: ['items', ''] }))
      expect(await screen.findByRole('button', { name: 'Sign in' })).toBeVisible()
      expect(router.state.location.pathname).toBe('/login')
      expect(screen.queryByText('Private item')).toBeNull()
      expect(queryClient.getQueryData(['items', ''])).toBeUndefined()
      expect(rejectedItems).toBeGreaterThan(0)
      expect(anonymousReads).toBeGreaterThan(0)
    }
    const password = await screen.findByLabelText('Password')
    await waitFor(() => expect(queryClient.getQueryState(['me'])?.status).toBe('error'))
    const errorToast = vi.spyOn(toast, 'error')
    const successToast = vi.spyOn(toast, 'success')
    const email = container.querySelector<HTMLInputElement>('input[type="email"]')!
    const sample = '12345678'
    fireEvent.change(email, { target: { value: 'person@example.com' } })
    fireEvent.change(password, { target: { value: sample } })
    fireEvent.submit(password.closest('form')!)
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/auth/sign-in/email'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'person@example.com', password: sample }),
        }),
      ),
    )

    const readsBeforeFocus = anonymousReads
    await act(async () => {
      fireEvent.focus(window)
      await expect(refreshImpersonation()).rejects.toMatchObject({ status: 401 })
    })
    expect(anonymousReads).toBeGreaterThan(readsBeforeFocus)

    signedIn = true
    await act(async () => {
      releasePassword(Response.json({}))
    })
    await waitFor(() => expect(router.state.location.pathname).toBe('/app'))
    await waitFor(() => expect(successToast).toHaveBeenCalled())
    expect(errorToast).not.toHaveBeenCalled()
    expect(
      screen.queryByText(/Invalid email or password|E-mail ou mot de passe incorrect/),
    ).toBeNull()
    expect(screen.queryByText(/Something went wrong|Une erreur est survenue/)).toBeNull()
  }

  it.each(['cold anonymous', 'expiry to login'] as const)(
    'finishes sign-in after %s when a focus refresh finds the user still anonymous',
    signInAfterFocus,
  )
})
