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

  it('sends credentials and the current fence and returns a typed 401', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () =>
        JSON.stringify({
          error: { code: 'UNAUTHORIZED', message: 'Unauthorized' },
          requestId: 'req_x',
        }),
    })
    vi.stubGlobal('fetch', fetchMock)
    setImpersonationFence('imp_test')
    const error = await apiFetch('/health').catch((err: unknown) => err)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 401, code: 'UNAUTHORIZED', requestId: 'req_x' })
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
