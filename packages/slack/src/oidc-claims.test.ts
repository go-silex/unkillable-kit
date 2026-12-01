import { type JWTPayload, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import {
  ACTOR,
  CLIENT_ID,
  createHarness,
  flowParams,
  type Harness,
  install,
  oidcSigner,
  T0,
} from './test/harness'

const teamClaim = 'https://slack.com/team_id'
const epoch = T0 / 1000

async function startProof() {
  const h = await createHarness()
  await install(h)
  const start = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })
  if (start.status !== 'ok') throw new Error(start.code)
  const { state, nonce } = flowParams(start.value.authorizationUrl)
  const signer = await oidcSigner(h.fake)
  const claims = {
    iss: 'https://slack.com',
    aud: CLIENT_ID,
    iat: epoch,
    exp: epoch + 900,
    nonce,
    sub: 'U123',
    [teamClaim]: 'T1',
  }
  return { h, state, claims, sign: signer.sign }
}

async function expectRefused(
  h: Harness,
  state: string,
  id_token: string,
  code = 'identity_invalid',
) {
  const access_token = crypto.randomUUID()
  h.fake.on('openid.connect.token', { body: { ok: true, id_token, access_token } })
  expect(
    await h.slack.completeAuthorization({
      actor: ACTOR,
      purpose: 'user_link',
      callback: { state, code: 'link-code' },
    }),
  ).toEqual({ status: 'permanent', code })
  expect(h.fake.of('openid.connect.token')).toHaveLength(1)
  expect(h.sqlite.prepare('SELECT * FROM slack_user_links').all()).toEqual([])
  expect(h.audit.map((event) => event.action)).toEqual(['slack.connected'])
}

describe('Slack OIDC proof', () => {
  it.each<[string, JWTPayload]>([
    ['another issuer', { iss: 'https://other.slack.com' }],
    ['another audience', { aud: 'other-client' }],
    ['an additional audience', { aud: [CLIENT_ID, 'other-client'] }],
    ['another authorized party', { azp: 'other-client' }],
    ['expired exp outside tolerance', { iat: epoch - 300, exp: epoch - 61 }],
    ['future iat outside tolerance', { iat: epoch + 61 }],
    ['iat older than 660 seconds', { iat: epoch - 661 }],
    ['iat before transaction creation minus 60 seconds', { iat: epoch - 61 }],
    ['future nbf outside tolerance', { nbf: epoch + 61 }],
    ['wrong nonce', { nonce: 'another-nonce' }],
    ['missing nonce', { nonce: undefined }],
    [
      'missing subject, despite an email and alternate User ID',
      { sub: undefined, email: 'user@example.test', 'https://slack.com/user_id': 'U123' },
    ],
    ['non-ASCII subject', { sub: 'U café' }],
    ['missing workspace claim', { [teamClaim]: undefined }],
    ['a workspace different from the installation', { [teamClaim]: 'T2' }],
    ['mismatched at_hash', { at_hash: 'AAAAAAAAAAAAAAAAAAAAAA' }],
  ])('rejects a correctly signed token with %s', async (_label, changed) => {
    const { h, state, claims, sign } = await startProof()
    await expectRefused(h, state, await sign({ ...claims, ...changed }))
  })

  it.each(['wrong signing key', 'unknown kid', 'HS256'] as const)('rejects %s', async (kind) => {
    const { h, state, claims, sign } = await startProof()
    const token =
      kind === 'HS256'
        ? await new SignJWT(claims)
            .setProtectedHeader({ alg: 'HS256', kid: 'jwk-1' })
            .sign(crypto.getRandomValues(new Uint8Array(32)))
        : await sign(claims, kind === 'unknown kid' ? { kid: 'not-published' } : {})
    if (kind === 'wrong signing key') await oidcSigner(h.fake)
    await expectRefused(h, state, token)
  })

  it.each([{ status: 503 }, 'network'] as const)(
    'classifies JWKS failure %j as a provider outage',
    async (failure) => {
      const { h, state, claims, sign } = await startProof()
      h.fake.jwksAnswer = failure
      await expectRefused(h, state, await sign(claims), 'provider_unavailable')
      expect(h.fake.jwksRequests).toEqual(['error'])
    },
  )

  it('classifies Slack rejecting the code as an invalid flow, not an identity verdict', async () => {
    const h = await createHarness()
    await install(h)
    const start = await h.slack.beginAuthorization({ actor: ACTOR, purpose: 'user_link' })
    if (start.status !== 'ok') throw new Error(start.code)
    const { state } = flowParams(start.value.authorizationUrl)
    h.fake.on('openid.connect.token', { body: { ok: false, error: 'invalid_code' } })
    expect(
      await h.slack.completeAuthorization({
        actor: ACTOR,
        purpose: 'user_link',
        callback: { state, code: 'link-code' },
      }),
    ).toEqual({ status: 'permanent', code: 'flow_invalid', providerCode: 'invalid_code' })
    expect(h.fake.jwksRequests).toEqual([])
    expect(h.sqlite.prepare('SELECT * FROM slack_user_links').all()).toEqual([])
  })

  it('does not accept an otherwise valid Slack JWT supplied by the browser', async () => {
    const { h, state, claims, sign } = await startProof()
    const callback = { state, code: 'link-code', id_token: await sign(claims) }
    expect(
      await h.slack.completeAuthorization({
        actor: ACTOR,
        purpose: 'user_link',
        callback,
      }),
    ).toEqual({ status: 'permanent', code: 'flow_invalid' })
    expect(h.fake.of('openid.connect.token')).toEqual([])
    expect(h.fake.jwksRequests).toEqual([])
    expect(h.sqlite.prepare('SELECT * FROM slack_user_links').all()).toEqual([])
  })
})
