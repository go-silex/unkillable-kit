import { RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { describe, expect, it, vi } from 'vitest'
import { configureImpersonation, refreshImpersonation } from '../lib/impersonation'
import { routeTree } from '../routeTree'
import { createMe } from '../test/factories'
import { createTestQueryClient } from '../test/query-client'
import { createTestRouter, renderWithAppProviders } from '../test/render'

describe('password sign-in session', () => {
  it('finishes sign-in when a focus refresh finds the user still anonymous', async () => {
    localStorage.setItem('kit.locale', 'en')
    const queryClient = createTestQueryClient()
    const router = createTestRouter(routeTree, '/login', queryClient)
    let releasePassword!: (response: Response) => void
    const passwordResponse = new Promise<Response>((resolve) => {
      releasePassword = resolve
    })
    let signedIn = false
    let anonymousReads = 0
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
        default:
          throw new Error(`Unexpected request: ${path}`)
      }
    })
    vi.stubGlobal('fetch', fetch)
    const errorToast = vi.spyOn(toast, 'error')
    const successToast = vi.spyOn(toast, 'success')
    configureImpersonation(queryClient, () => router.invalidate())
    await router.load()
    const { container } = renderWithAppProviders(<RouterProvider router={router} />, {
      queryClient,
    })
    const password = await screen.findByLabelText('Password')
    await waitFor(() => expect(queryClient.getQueryState(['me'])?.status).toBe('error'))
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
  })
})
