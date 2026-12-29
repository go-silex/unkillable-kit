/** A passkey on a Kit OpenID provider: it signs in, and never counts as password evidence. */
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { describe, expect, it } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import {
  codeCount,
  complete,
  continuation,
  ORIGIN,
  request,
  setup,
  start,
} from '../oidc/oidc-login-flow.fixture'
import { createOidcProvider } from '../oidc/oidc-provider'
import { createAuthenticator } from '../test/passkey-authenticator'
import { passkeyBrowser } from '../test/passkey-browser'
import { createPasskeys } from './passkeys'

async function provider() {
  const { client, database, secret, sqlite } = await setup(true)
  sqlite.exec(readKitSchemaSql('0046_passkeys.sql'))
  sqlite.exec('UPDATE "user" SET email_verified = 1')
  const auth = createBetterAuth({
    database,
    secret,
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    oidcProvider: createOidcProvider({
      loginPage: '/login',
      consentPage: '/consent',
      waitUntil: () => {},
    }),
    passkeys: createPasskeys({ rpName: 'Example', origin: ORIGIN }),
  })
  const authenticator = createAuthenticator('auth.example.test')
  sqlite
    .prepare(
      `INSERT INTO passkey (id, public_key, user_id, credential_id, counter, device_type, backed_up)
       SELECT 'pk-1', ?, id, ?, 0, 'singleDevice', 0 FROM "user" WHERE email = 'user@example.test'`,
    )
    .run(authenticator.publicKey, authenticator.id)
  const browser = passkeyBrowser(ORIGIN, async (url, init) => {
    const response = await request(auth, url, init)
    const { status, headers } = response
    return { status, headers, body: await response.json() }
  })
  return { auth, authenticator, browser, client, sqlite }
}

describe('passkey sign-in during an OpenID authorization', () => {
  it.each([{ prompt: 'login' }, { max_age: '0' }])(
    'refuses %o before any session',
    async (freshness) => {
      const { auth, authenticator, browser, client, sqlite } = await provider()
      const sessions = () => sqlite.prepare('SELECT count(*) FROM session').pluck().get()
      const before = sessions()
      const oauth_query = await start(auth, client.client_id, 'GET', freshness)
      expect(await browser.signIn(authenticator, {}, { oauth_query })).toMatchObject({
        status: 400,
        body: { code: 'OIDC_PASSWORD_REQUIRED' },
      })
      expect(sessions()).toBe(before)
      expect(codeCount(sqlite)).toBe(0)
    },
  )

  it('continues an authorization without a freshness constraint', async () => {
    const { auth, authenticator, browser, client } = await provider()
    const oauth_query = await start(auth, client.client_id, 'GET')
    const reply = await browser.signIn(authenticator, {}, { oauth_query })
    const url = await continuation(Response.json(reply.body, { status: reply.status }))
    await complete(auth, client, url, 'user@example.test')
  })
})
