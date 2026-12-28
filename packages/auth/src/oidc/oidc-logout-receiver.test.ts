/** @vitest-environment node */
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { beforeEach, expect, it, vi } from 'vitest'
import { createOidcLogoutReceiver, type OidcLogoutReceiverOptions } from './oidc-logout-receiver'

const ISSUER = 'https://issuer.example.test'
const ENDPOINT = 'https://app.example.test/oidc/logout'
const NOW = Date.UTC(2026, 0, 5, 10)
const iat = NOW / 1000
const event = { 'http://schemas.openid.net/event/backchannel-logout': {} }
const keys = await generateKeyPair('RS256')
const foreign = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k', alg: 'RS256' }
const base = { iss: ISSUER, aud: 'client-a', sub: 'subject-1', iat, exp: iat + 120, jti: 'j' }

let documents: Record<string, () => Response>
const fetch: NonNullable<OidcLogoutReceiverOptions['fetch']> = async (url) =>
  documents[new URL(url).pathname]?.() ?? new Response(null, { status: 503 })

beforeEach(() => {
  documents = {
    '/.well-known/openid-configuration': () =>
      Response.json({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks` }),
    '/jwks': () => Response.json({ keys: [jwk] }),
  }
})

const sign = (claims: Record<string, unknown>, key = keys.privateKey) =>
  new SignJWT({ ...base, events: event, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k', typ: 'logout+jwt' })
    .sign(key)

const form = (...tokens: string[]) =>
  new Request(ENDPOINT, {
    method: 'POST',
    body: new URLSearchParams(tokens.map((token) => ['logout_token', token])),
  })

async function receive(request: Request, now = NOW) {
  const apply = vi.fn(async () => undefined)
  const receiver = createOidcLogoutReceiver({
    issuer: ISSUER,
    clientId: 'client-a',
    fetch,
    now: () => now,
  })
  const response = await receiver.receive(request, apply)
  expect(response.headers.get('cache-control')).toBe('no-store')
  return { status: response.status, notices: apply.mock.calls.flat() }
}

it('tells one ended session from all sessions of the subject', async () => {
  expect(await receive(form(await sign({ sid: 's-1' })))).toEqual({
    status: 200,
    notices: [{ scope: 'session', issuer: ISSUER, sid: 's-1', issuedAt: iat }],
  })
  expect(await receive(form(await sign({ sid: 's-1', sub: undefined })))).toMatchObject({
    status: 200,
    notices: [{ scope: 'session', sid: 's-1' }],
  })
  expect(await receive(form(await sign({})))).toEqual({
    status: 200,
    notices: [{ scope: 'account', issuer: ISSUER, subject: 'subject-1', issuedAt: iat }],
  })
})

it.each<[string, Record<string, unknown>]>([
  ['another audience', { aud: 'client-b' }],
  ['another issuer', { iss: 'https://other.example.test' }],
  ['an ID token nonce', { nonce: 'n' }],
  ['no logout event', { events: undefined }],
  ['another event', { events: { 'https://example.test/event': {} } }],
  ['a malformed event', { events: { [Object.keys(event)[0]]: true } }],
  ['neither subject nor session', { sub: undefined }],
  ['an empty session', { sid: '' }],
  ['no expiry', { exp: undefined }],
  ['no issue time', { iat: undefined }],
  ['no identifier', { jti: undefined }],
])('refuses a token with %s', async (_name, claims) => {
  expect(await receive(form(await sign(claims)))).toEqual({ status: 400, notices: [] })
})

it('refuses a forged, unsigned, expired or malformed request', async () => {
  const valid = await sign({ sid: 's-1' })
  const unsigned = `${btoa('{"alg":"none"}')}.${valid.split('.')[1]}.`
  const refused = { status: 400, notices: [] }
  expect(await receive(form(await sign({ sid: 's-1' }, foreign.privateKey)))).toEqual(refused)
  expect(await receive(form(unsigned))).toEqual(refused)
  expect(await receive(form(valid), NOW + 10 * 60_000)).toEqual(refused)
  expect(await receive(form(valid, valid))).toEqual(refused)
  expect(await receive(form())).toEqual(refused)
  expect(await receive(new Request(ENDPOINT, { method: 'POST', body: valid }))).toEqual(refused)
  expect(await receive(new Request(`${ENDPOINT}?logout_token=${valid}`))).toEqual(refused)
})

it.each(['/.well-known/openid-configuration', '/jwks'])(
  'reports an unreadable %s as unavailable, then accepts the same token',
  async (path) => {
    const token = await sign({ sid: 's-1' })
    const answer = documents[path]
    documents[path] = () => new Response(null, { status: 503 })
    expect(await receive(form(token))).toEqual({ status: 503, notices: [] })
    documents[path] = answer
    expect((await receive(form(token))).status).toBe(200)
  },
)

it('accepts only the algorithms the issuer declares for ID tokens', async () => {
  const token = await sign({ sid: 's-1' })
  const declare = (algorithms?: string[]) => {
    documents['/.well-known/openid-configuration'] = () =>
      Response.json({
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/jwks`,
        id_token_signing_alg_values_supported: algorithms,
      })
  }
  declare(['ES256'])
  expect(await receive(form(token))).toEqual({ status: 400, notices: [] })
  declare(['ES256', 'RS256'])
  expect((await receive(form(token))).status).toBe(200)

  // Without a declaration, RS256 alone, even if the issuer publishes another key.
  const other = await generateKeyPair('ES256')
  const published = { ...(await exportJWK(other.publicKey)), kid: 'e', alg: 'ES256' }
  documents['/jwks'] = () => Response.json({ keys: [jwk, published] })
  const elliptic = await new SignJWT({ ...base, events: event, sid: 's-1' })
    .setProtectedHeader({ alg: 'ES256', kid: 'e' })
    .sign(other.privateKey)
  declare()
  expect(await receive(form(elliptic))).toEqual({ status: 400, notices: [] })
  declare(['ES256'])
  expect((await receive(form(elliptic))).status).toBe(200)
})

it('never reads signing keys over http', async () => {
  documents['/.well-known/openid-configuration'] = () =>
    Response.json({ issuer: ISSUER, jwks_uri: 'http://issuer.example.test/jwks' })
  expect((await receive(form(await sign({ sid: 's-1' })))).status).toBe(503)
})

it('does not acknowledge a notice the App failed to apply', async () => {
  const receiver = createOidcLogoutReceiver({
    issuer: ISSUER,
    clientId: 'client-a',
    fetch,
    now: () => NOW,
  })
  const request = form(await sign({ sid: 's-1' }))
  await expect(
    receiver.receive(request, () => Promise.reject(new Error('store down'))),
  ).rejects.toThrow('store down')
})
