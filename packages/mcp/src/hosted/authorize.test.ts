import { AuthorizationError } from '@cloudflare/workers-oauth-provider'
import { afterEach, expect, it, vi } from 'vitest'
import { type AuthorizeDeps, type AuthorizeEnv, handleAuthorize } from './authorize'
import { authorizeUrl, fixture, REDIRECT, USER } from './oauth-fixture.test-support'

const EMAIL = 'demo@kit.local'
const LOCATION = `${REDIRECT}?code=authorization-code`
const DEMO_CONSENT = { mode: 'demo-loopback', email: EMAIL } as const

async function authorization() {
  const f = fixture()
  const env: AuthorizeEnv = {
    OAUTH_KV: f.kv,
    OAUTH_PROVIDER: f.helpers,
    DB: f.auth.db as unknown as D1Database,
  }
  const request = new Request(await authorizeUrl(await f.register()))
  const deps: AuthorizeDeps = {
    accountAdmission: async () => null,
    apiBaseUrl: new URL(request.url).origin,
    consent: 'always',
    identityPort: {
      resolve: async () => ({ userId: USER, email: EMAIL, credentialGeneration: 0 }),
    },
  }

  async function submit(page: Response, decision: 'yes' | 'no') {
    const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? ''
    return new Request(request, {
      method: 'POST',
      headers: { cookie },
      body: new URLSearchParams({ csrf, consent: decision }),
    })
  }

  return { deps, env, request, submit }
}

function forbidTimer() {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
    throw new Error('This response must not wait for a timer')
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each(['auto-approved GET', 'consent POST'] as const)(
  'holds the code for one second after provider completion: %s',
  async (path) => {
    const { env, request, deps, submit } = await authorization()
    const input =
      path === 'auto-approved GET'
        ? request
        : await submit(await handleAuthorize(request, env, deps), 'yes')
    let finish!: (value: { redirectTo: string }) => void
    const completion = new Promise<{ redirectTo: string }>((resolve) => {
      finish = resolve
    })
    const started = new Promise<void>((resolve) => {
      vi.spyOn(env.OAUTH_PROVIDER, 'completeAuthorization').mockImplementation(() => {
        resolve()
        return completion
      })
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const delivered = vi.fn((response: Response) => response)
    const result = handleAuthorize(input, env, { ...deps, consent: DEMO_CONSENT }).then(delivered)

    await started
    // Time spent inside the provider does not count towards the wait.
    await vi.advanceTimersByTimeAsync(1_500)
    expect(delivered).not.toHaveBeenCalled()
    finish({ redirectTo: LOCATION })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(delivered).toHaveBeenCalledTimes(1)
    const response = await result
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(LOCATION)
  },
)

it.each([undefined, REDIRECT])(
  'returns a provider error without waiting (redirect=%s)',
  async (redirectUri) => {
    const { env, request, deps } = await authorization()
    vi.spyOn(env.OAUTH_PROVIDER, 'completeAuthorization').mockRejectedValue(
      new AuthorizationError('invalid_request', {
        description: 'Invalid authorization request',
        ...(redirectUri ? { redirectUri } : {}),
      }),
    )
    forbidTimer()
    const response = await handleAuthorize(request, env, { ...deps, consent: DEMO_CONSENT })
    if (redirectUri) {
      expect(response.status).toBe(302)
      const location = new URL(response.headers.get('location') ?? '')
      expect(location.searchParams.get('error')).toBe('invalid_request')
      expect(location.searchParams.has('code')).toBe(false)
    } else {
      expect(response.status).toBe(400)
      expect(await response.text()).toBe('Invalid authorization request')
    }
  },
)

it('returns the consent page and denial without waiting', async () => {
  const { env, request, deps, submit } = await authorization()
  forbidTimer()
  const page = await handleAuthorize(request, env, deps)
  expect(page.status).toBe(200)
  expect(page.headers.get('content-type')).toContain('text/html')
  const denied = await handleAuthorize(await submit(page, 'no'), env, deps)
  expect(denied.status).toBe(302)
  const location = new URL(denied.headers.get('location') ?? '')
  expect(location.searchParams.get('error')).toBe('access_denied')
  expect(location.searchParams.has('code')).toBe(false)
})
