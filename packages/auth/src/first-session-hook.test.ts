import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFirstSessionAfterHook } from './first-session-hook'

describe('first session hook', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('no-ops when handler is omitted or userId missing', async () => {
    await expect(createFirstSessionAfterHook()({ userId: 'u1' })).resolves.toBeUndefined()
    const handler = vi.fn(async () => {})
    await createFirstSessionAfterHook(handler)({})
    await createFirstSessionAfterHook(handler)({ userId: null })
    expect(handler).not.toHaveBeenCalled()
  })

  it('forwards userId to the product handler', async () => {
    const handler = vi.fn(async () => {})
    await createFirstSessionAfterHook(handler)({ userId: 'usr_1' })
    expect(handler).toHaveBeenCalledWith({ userId: 'usr_1' })
  })

  it('resolves after a handler failure with allowlisted diagnostics', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = vi.fn(async () => {
      throw new Error('synthetic first session handler failure')
    })
    await expect(createFirstSessionAfterHook(handler)({ userId: 'usr_1' })).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledOnce()
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toStrictEqual({
      level: 'error',
      msg: 'audit_append_failed',
      action: 'first_login',
      requestId: 'session_hook',
    })
  })
})
