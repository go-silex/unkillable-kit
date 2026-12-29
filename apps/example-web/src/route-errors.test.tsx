import type { QueryClient } from '@tanstack/react-query'
import { createRootRouteWithContext, RouterProvider } from '@tanstack/react-router'
import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RouteErrorComponent } from './components/route-error'
import type { HealthResponse } from './lib/health'
import { routeTree } from './routeTree'
import { createTestRouter, renderWithAppProviders } from './test/render'

describe('route fallbacks', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ok: true, requestId: 'r' } satisfies HealthResponse)),
    )
  })
  it.each([
    ['en', 'Page not found', 'Back to home'],
    ['fr', 'Page introuvable', 'Retour à l’accueil'],
  ])('shows a home link for unknown routes in %s', async (locale, title, home) => {
    localStorage.setItem('kit.locale', locale)
    const router = createTestRouter(routeTree, '/missing-page')
    await router.load()
    renderWithAppProviders(<RouterProvider router={router} />)
    expect(await screen.findByText(title)).toBeTruthy()
    expect(screen.getByRole('link', { name: home }).getAttribute('href')).toBe('/')
  })

  it('renders error actions as links without native button warnings', async () => {
    localStorage.setItem('kit.locale', 'en')
    const warning = vi.spyOn(console, 'error')
    const warningLog = vi.spyOn(console, 'warn')
    const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({
      component: () => <RouteErrorComponent error={new Error('Oops')} reset={() => {}} />,
    })
    const router = createTestRouter(root, '/')
    await router.load()
    renderWithAppProviders(<RouterProvider router={router} />)
    expect(screen.getByRole('link', { name: 'Contact support' }).getAttribute('href')).toMatch(
      /^mailto:/,
    )
    expect([...warning.mock.calls, ...warningLog.mock.calls].flat().join(' ')).not.toContain(
      'nativeButton',
    )
    warning.mockRestore()
    warningLog.mockRestore()
  })
})
