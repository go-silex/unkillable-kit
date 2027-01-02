/** @vitest-environment node */
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOidcClient, type OidcClientOptions, type OidcSignInResult } from './oidc-client'
import { cookies } from './oidc-test.fixture'

const ISSUER = 'https://issuer.example.test'
const CALLBACK = 'https://app.example.test/oidc/callback'
const keys = await generateKeyPair('RS256')
const foreign = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k', alg: 'RS256' }

type TokenOverrides = { claims?: Record<string, unknown>; key?: CryptoKey }
let overrides: TokenOverrides
let nonce: string
let metadata: Record<string, unknown>
let requests: { path: string; headers: Headers; body: string }[]

/** Reference issuer whose answers a test can falsify; the real provider is covered on workerd. */
const issuerFetch: NonNullable<OidcClientOptions['fetch']> = async (url, init) => {
  const path = new URL(url).pathname
  requests.push({ path, headers: new Headers(init.headers), body: String(init.body ?? '') })
  if (path === '/.well-known/openid-configuration') return Response.json(metadata)
  if (path === '/jwks') return Response.json({ keys: [jwk] })
  const now = Math.floor(Date.now() / 1000)
  const idToken = await new SignJWT({
    iss: ISSUER,
    aud: 'client-a',
    sub: 'subject-1',
    nonce,
    iat: now,
    exp: now + 60,
    ...overrides.claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' })
    .sign(overrides.key ?? keys.privateKey)
  return Response.json({ access_token: 'provider-token', token_type: 'bearer', id_token: idToken })
}

const options: OidcClientOptions = {
  issuer: ISSUER,
  clientId: 'client-a',
  clientSecret: 'client-secret-value',
  callbackUrl: CALLBACK,
  secret: 'a-test-secret-of-at-least-32-characters',
  allowReturnTo: ({ pathname }) => pathname === '/' || pathname.startsWith('/app/'),
  defaultReturnTo: '/app/home',
  fetch: issuerFetch,
}

beforeEach(() => {
  overrides = {}
  requests = []
  metadata = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`,
  }
})
afterEach(() => vi.useRealTimers())

async function begin(returnTo?: string, input: Partial<OidcClientOptions> = {}) {
  const response = await createOidcClient({ ...options, ...input }).start(returnTo)
  const query = new URL(response.headers.get('location') as string).searchParams
  nonce = query.get('nonce') as string
  return { query, cookie: cookies(response), state: query.get('state') as string }
}

async function finish(
  query: string,
  cookie: string,
  input: Partial<OidcClientOptions> = {},
  method = 'GET',
  received = CALLBACK,
) {
  let result: OidcSignInResult | undefined
  const response = await createOidcClient({ ...options, ...input }).complete(
    new Request(`${received}?${query}`, { method, headers: { cookie } }),
    (outcome) => {
      result = outcome
      return Response.redirect('https://app.example.test/next')
    },
  )
  return { response, result: result as OidcSignInResult }
}

describe('configuration', () => {
  it.each<[string, Partial<OidcClientOptions>]>([
    ['http issuer', { issuer: 'http://issuer.example.test' }],
    ['issuer query', { issuer: `${ISSUER}?tenant=a` }],
    ['loopback http issuer', { issuer: 'http://localhost:8787' }],
    ['http callback', { callbackUrl: 'http://app.example.test/callback' }],
    ['callback query', { callbackUrl: `${CALLBACK}?a=b` }],
    ['callback fragment', { callbackUrl: `${CALLBACK}#a` }],
    ['callback credentials', { callbackUrl: 'https://u:p@app.example.test/callback' }],
    ['relative callback', { callbackUrl: '/callback' }],
    ['missing client secret', { clientSecret: '' }],
    ['short sealing secret', { secret: 'short' }],
    ['scopes without openid', { scopes: ['email'] }],
    ['foreign default destination', { defaultReturnTo: '//evil.example.test' }],
  ])('refuses %s', (_name, input) => {
    expect(() => createOidcClient({ ...options, ...input })).toThrow('@kit/auth: OIDC')
  })

  it('refuses a callback URL that would not be sent as registered', () => {
    const callbackUrl = 'https://app.example.test:443/oidc/callback'
    expect(() => createOidcClient({ ...options, callbackUrl })).toThrow(`set as ${CALLBACK}`)
  })

  it.each([
    ['another issuer', ISSUER, 'https://other.example.test'],
    ['a different spelling', ISSUER, `${ISSUER}/`],
    [
      'a discovery document URL',
      `${ISSUER}/.well-known/openid-configuration`,
      'https://other.example.test',
    ],
    [
      'a multitenant authority',
      'https://login.microsoftonline.com/common/v2.0',
      'https://login.microsoftonline.com/{tenantid}/v2.0',
    ],
  ])('refuses %s before redirecting', async (_name, issuer, discovered) => {
    metadata.issuer = discovered
    const fetch: OidcClientOptions['fetch'] = async () => Response.json(metadata)
    await expect(createOidcClient({ ...options, issuer, fetch }).start()).rejects.toThrow(
      /^@kit\/auth: OIDC sign-in could not start \(\w+\)$/,
    )
  })

  it('never sends the client secret over http', async () => {
    metadata.token_endpoint = 'http://remote.example.test/token'
    const { state, cookie } = await begin()
    expect((await finish(`code=c&state=${state}`, cookie)).result.status).toBe('failed')
    expect(requests.some(({ headers }) => headers.has('authorization'))).toBe(false)
  })
})

describe('return destination', () => {
  it.each([
    ['/app/a?b=c#d', '/app/a?b=c#d'],
    ['/', '/'],
    ['/admin', '/app/home'],
    ['/app/../admin', '/app/home'],
    ['/app/%2e%2e/admin', '/app/home'],
    ['app/a', '/app/home'],
    ['https://evil.example.test/app/a', '/app/home'],
    ['https://app.example.test/app/a', '/app/home'],
    ['//evil.example.test/app/a', '/app/home'],
    ['/\\evil.example.test/app/a', '/app/home'],
    ['/\t/evil.example.test/app/a', '/app/home'],
    ['/app/..//evil.example.test', '/app/home'],
    ['javascript:alert(1)', '/app/home'],
    [`/app/${'a'.repeat(5000)}`, '/app/home'],
    [undefined, '/app/home'],
  ])('sends %s to %s', async (requested, expected) => {
    const { state, cookie } = await begin(requested)
    expect((await finish(`code=c&state=${state}`, cookie)).result).toMatchObject({
      status: 'verified',
      returnTo: expected,
    })
  })

  it('keeps the largest accepted destination within the browser cookie limit', async () => {
    const largest = `/app/?${'\\'.repeat(505)}`
    const response = await createOidcClient(options).start(largest)
    expect((response.headers.get('set-cookie') as string).length).toBeLessThan(4096)
    const query = new URL(response.headers.get('location') as string).searchParams
    nonce = query.get('nonce') as string
    const { result } = await finish(`code=c&state=${query.get('state')}`, cookies(response))
    expect(result).toMatchObject({ status: 'verified', returnTo: largest })
  })
})

describe('attempt', () => {
  it('sends the PKCE verifier and client credentials only to the token endpoint', async () => {
    const { query, state, cookie } = await begin('/app/a')
    await finish(`code=c&state=${state}`, cookie)
    const token = requests.find(({ path }) => path === '/token')
    const body = new URLSearchParams(token?.body)
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(body.get('code_verifier') as string),
    )
    expect(Buffer.from(digest).toString('base64url')).toBe(query.get('code_challenge'))
    expect(body.get('redirect_uri')).toBe(CALLBACK)
    expect(token?.headers.get('authorization')).toMatch(/^Basic /)
    expect(body.has('client_secret')).toBe(false)
  })

  it('reports an expired attempt with its destination and restarts with fresh values', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = await begin('/app/a')
    vi.setSystemTime(Date.now() + 10 * 60 * 1000)
    requests = []
    const expired = await finish(`code=c&state=${first.state}`, first.cookie)
    expect(expired.result).toEqual({ status: 'expired', returnTo: '/app/a' })
    expect(expired.response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(requests).toEqual([])

    const second = await begin(expired.result.returnTo)
    for (const name of ['state', 'nonce', 'code_challenge']) {
      expect(second.query.get(name)).not.toBe(first.query.get(name))
    }
    expect((await finish(`code=c&state=${second.state}`, second.cookie)).result).toMatchObject({
      status: 'verified',
      returnTo: '/app/a',
    })
  })

  it.each<[string, (a: { state: string; cookie: string }) => Parameters<typeof finish>]>([
    ['no cookie', ({ state }) => [`code=c&state=${state}`, '']],
    ['no state', ({ cookie }) => ['code=c', cookie]],
    ['another state', ({ cookie }) => ['code=c&state=other', cookie]],
    ['a duplicated state', (a) => [`code=c&state=${a.state}&state=${a.state}`, a.cookie]],
    ['a forged cancellation', ({ cookie }) => ['error=access_denied&state=other', cookie]],
    ['an altered cookie', (a) => [`code=c&state=${a.state}`, a.cookie.slice(0, -2)]],
    ['a duplicated cookie', (a) => [`code=c&state=${a.state}`, `${a.cookie}; ${a.cookie}`]],
    ['a POST', (a) => [`code=c&state=${a.state}`, a.cookie, {}, 'POST']],
    ['another path', (a) => [`code=c&state=${a.state}`, a.cookie, {}, 'GET', `${CALLBACK}/b`]],
    [
      'another origin',
      (a) => [
        `code=c&state=${a.state}`,
        a.cookie,
        {},
        'GET',
        'https://other.example.test/oidc/callback',
      ],
    ],
    ['another client', (a) => [`code=c&state=${a.state}`, a.cookie, { clientId: 'client-b' }]],
    [
      'another issuer',
      (a) => [`code=c&state=${a.state}`, a.cookie, { issuer: 'https://other.example.test' }],
    ],
    [
      'another callback',
      (a) => [
        `code=c&state=${a.state}`,
        a.cookie,
        { callbackUrl: `${CALLBACK}/b` },
        'GET',
        `${CALLBACK}/b`,
      ],
    ],
  ])('treats %s as mismatched before contacting the issuer', async (_name, args) => {
    const attempt = await begin('/app/a')
    requests = []
    const { result, response } = await finish(...args(attempt))
    expect(result).toEqual({ status: 'mismatched', returnTo: '/app/home' })
    expect(response.headers.has('set-cookie')).toBe(false)
    expect(requests).toEqual([])
  })
})

describe('attempts sharing one browser', () => {
  it('keeps each one across tabs, Apps on one hostname and a late callback', async () => {
    const other = { clientId: 'client-b', callbackUrl: 'https://app.example.test:8443/callback' }
    const late = await begin('/app/late')
    const lateNonce = nonce
    const jar = [late.cookie]
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetch: OidcClientOptions['fetch'] = async (url, init) => {
      await held
      return issuerFetch(url, init)
    }
    const pending = finish(`code=c&state=${late.state}`, jar.join('; '), { fetch })

    const second = await begin('/app/second')
    const secondNonce = nonce
    const foreign = await begin('/app/foreign', other)
    const foreignNonce = nonce
    jar.push(second.cookie, foreign.cookie)
    expect(new Set(jar.map((pair) => pair.split('=', 1)[0])).size).toBe(3)

    nonce = lateNonce
    release()
    const { response, result } = await pending
    expect(result).toMatchObject({ status: 'verified', returnTo: '/app/late' })
    expect(response.headers.getSetCookie()).toHaveLength(1)
    expect(response.headers.get('set-cookie')).toContain(`${late.cookie.split('=', 1)[0]}=;`)
    jar.shift()

    nonce = secondNonce
    expect((await finish(`code=c&state=${second.state}`, jar.join('; '))).result).toMatchObject({
      status: 'verified',
      returnTo: '/app/second',
    })
    nonce = foreignNonce
    overrides = { claims: { aud: 'client-b' } }
    expect(
      (
        await finish(
          `code=c&state=${foreign.state}`,
          jar.join('; '),
          other,
          'GET',
          other.callbackUrl,
        )
      ).result,
    ).toMatchObject({ status: 'verified', returnTo: '/app/foreign' })
  })
})

describe('issuer response', () => {
  it.each<[string, TokenOverrides]>([
    ['issuer', { claims: { iss: 'https://other.example.test' } }],
    ['audience', { claims: { aud: 'client-b' } }],
    ['nonce', { claims: { nonce: 'other' } }],
    ['missing nonce', { claims: { nonce: undefined } }],
    ['expiry', { claims: { exp: 1 } }],
    ['signature', { key: foreign.privateKey }],
  ])('refuses an ID token with a wrong %s', async (_name, tokenOverrides) => {
    const { state, cookie } = await begin('/app/a')
    overrides = tokenOverrides
    const { result, response } = await finish(`code=c&state=${state}`, cookie)
    expect(result).toMatchObject({ status: 'failed', returnTo: '/app/a' })
    expect(JSON.stringify(result)).not.toMatch(/provider-token|eyJ/)
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('refuses a response naming another issuer', async () => {
    const { state, cookie } = await begin()
    const query = `code=c&state=${state}&iss=https://other.example.test`
    expect((await finish(query, cookie)).result.status).toBe('failed')
    expect(requests.some(({ path }) => path === '/token')).toBe(false)
  })

  it('separates cancellation from other issuer errors', async () => {
    const { state, cookie } = await begin()
    expect((await finish(`error=access_denied&state=${state}`, cookie)).result.status).toBe(
      'cancelled',
    )
    expect((await finish(`error=server_error&state=${state}`, cookie)).result).toMatchObject({
      status: 'failed',
      code: 'server_error',
    })
  })

  it('reports an unreachable issuer without its error detail', async () => {
    const fetch = () => Promise.reject(new TypeError('private network detail'))
    await expect(createOidcClient({ ...options, fetch }).start()).rejects.toThrow(
      new Error('@kit/auth: OIDC sign-in could not start (unknown)'),
    )
    const { state, cookie } = await begin('/app/a')
    expect((await finish(`code=c&state=${state}`, cookie, { fetch })).result).toEqual({
      status: 'failed',
      returnTo: '/app/a',
      code: undefined,
    })
  })
})

describe('revalidation', () => {
  const NOW = Date.UTC(2026, 0, 5, 10)
  const ask = async (now = NOW) => {
    const client = createOidcClient({ ...options, now: () => now })
    const check = await client.revalidate({ sessionId: 'session-1', returnTo: '/app/a' })
    if (check.status !== 'redirect') throw new Error(check.status)
    const query = new URL(check.response.headers.get('location') as string).searchParams
    nonce = query.get('nonce') as string
    return { query, state: query.get('state') as string, cookie: cookies(check.response) }
  }
  const asked = { sessionId: 'session-1', requestedAt: NOW }

  it('asks without a page and ties the answer to the session and the time of the request', async () => {
    const { query, state, cookie } = await ask()
    expect(query.get('prompt')).toBe('none')
    const answered = await finish(`code=c&state=${state}`, cookie, { now: () => NOW + 60_000 })
    expect(answered.result).toMatchObject({
      status: 'verified',
      returnTo: '/app/a',
      revalidation: asked,
    })
    const late = await finish(`code=c&state=${state}`, cookie, { now: () => NOW + 600_000 })
    expect(late.result).toEqual({ status: 'expired', returnTo: '/app/a', revalidation: asked })
  })

  it('reports an ended issuer session, and leaves sign-in results unmarked', async () => {
    const { state, cookie } = await ask()
    const ended = await finish(`error=login_required&state=${state}`, cookie, { now: () => NOW })
    expect(ended.result).toEqual({
      status: 'failed',
      code: 'login_required',
      returnTo: '/app/a',
      revalidation: asked,
    })
    const signIn = await begin('/app/a')
    expect(signIn.query.has('prompt')).toBe(false)
    const { result } = await finish(`code=c&state=${signIn.state}`, signIn.cookie)
    expect(result.status).toBe('verified')
    expect(result).not.toHaveProperty('revalidation')
  })

  it('asks for a new authentication only on request', async () => {
    const start = async (request: { reauthenticate?: boolean }) => {
      const response = await createOidcClient(options).start('/app/a', request)
      return new URL(response.headers.get('location') as string).searchParams.get('prompt')
    }
    expect(await start({ reauthenticate: true })).toBe('login')
    expect(await start({ reauthenticate: undefined })).toBeNull()
  })

  it('reports an unreachable issuer instead of throwing', async () => {
    const fetch: OidcClientOptions['fetch'] = async () => new Response(null, { status: 503 })
    const check = await createOidcClient({ ...options, fetch }).revalidate({ sessionId: 's' })
    expect(check.status).toBe('unavailable')
  })
})
