/** @vitest-environment node */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiErrorToMessage, apiFetch, setImpersonationFence } from './api'

describe('ApiError', () => {
  it('apiErrorToMessage maps ErrorCode via Messages catalog', () => {
    const catalog = {
      error: 'Erreur',
      errUnauthorized: 'Session expirée ou non authentifié',
      errValidation: 'Données invalides',
    } as import('../messages/fr').Messages
    const err = new ApiError(401, {
      error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
      requestId: 'req_x',
    })
    expect(apiErrorToMessage(err, catalog)).toBe('Session expirée ou non authentifié')
  })
})

describe('apiFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    setImpersonationFence(null)
  })

  it('sends credentials and the current impersonation fence', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    })
    vi.stubGlobal('fetch', fetchMock)
    setImpersonationFence('imp_test')
    const data = await apiFetch<{ ok: boolean }>('/health')
    expect(data.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      '/health',
      expect.objectContaining({
        credentials: 'include',
        headers: expect.any(Headers),
      }),
    )
    expect(fetchMock.mock.calls[0]?.[1].headers.get('X-Impersonation-Id')).toBe('imp_test')
  })
})
