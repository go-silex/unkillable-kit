import { OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { afterEach, expect, it, vi } from 'vitest'
import { authorizeUrl, fixture, USER } from './oauth-fixture.test-support'

const IDENTITY = { userId: USER, credentialGeneration: 0 }

function forbidTimer() {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
    throw new Error('This response must not wait for a timer')
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each(['code exchange', 'refresh'] as const)(
  'holds the %s response for one full second after the provider returns',
  async (flow) => {
    const f = fixture()
    const code = await f.code(IDENTITY)
    let start = () => f.exchange(code)
    if (flow === 'refresh') {
      const initial = await f.exchange(code, code.verifier, true)
      expect(initial.status).toBe(200)
      const { refresh_token } = (await initial.json()) as { refresh_token: string }
      start = () => f.refresh(code.clientId, refresh_token)
    }

    let finish!: () => void
    const allowedToReturn = new Promise<void>((resolve) => {
      finish = resolve
    })
    const fetch = OAuthProvider.prototype.fetch
    const providerReady = new Promise<Response>((resolve) => {
      vi.spyOn(OAuthProvider.prototype, 'fetch').mockImplementation(async function (
        this: OAuthProvider<unknown>,
        request,
        env,
        ctx,
      ) {
        const response = await fetch.call(this, request, env, ctx)
        resolve(response)
        await allowedToReturn
        return response
      })
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const delivered = vi.fn((response: Response) => response)
    const result = start().then(delivered)

    expect((await providerReady).status).toBe(200)
    await vi.advanceTimersByTimeAsync(1_500)
    expect(delivered).not.toHaveBeenCalled()
    finish()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(delivered).toHaveBeenCalledTimes(1)
    const response = await result
    expect(response.headers.get('cache-control')).toContain('no-store')
    expect(await response.json()).toMatchObject({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
    })
  },
)

it.each([
  ['invalid code verifier', 400, 'invalid_grant'],
  ['admission refusal', 400, 'invalid_grant'],
  ['admission unavailable', 503, 'temporarily_unavailable'],
  ['storage unavailable', 503, 'temporarily_unavailable'],
] as const)('returns /token errors without a timer: %s', async (failure, status, error) => {
  const f = fixture(async () => {
    if (failure === 'admission unavailable') throw new Error('Admission unavailable')
    return failure !== 'admission refusal'
  })
  const code = await f.code(IDENTITY)
  if (failure === 'storage unavailable') {
    vi.spyOn(f.kv, 'put').mockRejectedValueOnce(
      new OAuthError('temporarily_unavailable', {
        description: 'Storage unavailable',
        statusCode: 503,
      }),
    )
  }
  forbidTimer()
  const verifier = failure === 'invalid code verifier' ? `${code.verifier}x` : code.verifier
  const response = await f.exchange(code, verifier)
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error })
})

it('does not wait on preflight, revocation or non-token routes', async () => {
  const f = fixture()
  const code = await f.code(IDENTITY)
  const initial = await f.exchange(code, code.verifier, true)
  expect(initial.status).toBe(200)
  const { access_token } = (await initial.json()) as { access_token: string }
  const authorize = await authorizeUrl(code.clientId)
  const token = new URL('/token', authorize)
  forbidTimer()

  await f.register()
  const metadata = await f.fetch(
    new Request(new URL('/.well-known/oauth-authorization-server', token)),
  )
  expect(metadata.status).toBe(200)
  expect((await f.call(access_token)).status).toBe(200)
  expect((await f.fetch(new Request(token, { method: 'OPTIONS' }))).status).toBe(204)
  const revoked = await f.fetch(
    new Request(token, {
      method: 'POST',
      body: new URLSearchParams({ client_id: code.clientId, token: access_token }),
    }),
  )
  expect(revoked.status).toBe(200)
  expect(await revoked.text()).toBe('')
  expect((await f.call(access_token)).status).toBe(401)
  f.setAccountState('disabled')
  expect((await f.fetch(new Request(authorize))).status).toBe(401)
})
