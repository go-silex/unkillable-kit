import { createBetterAuth } from '@kit/auth/factory'
import { disableAccount, enableAccount } from '@kit/auth/repos/account-state'
import { createDb } from '@kit/db'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { expect, it, vi } from 'vitest'
import type { AuthFixture } from './auth-fixture.test-support'
import { authorizeUrl, fixture, USER } from './oauth-fixture.test-support'

vi.mock('./grant-write-window', () => ({ waitForGrantWriteWindow: async () => {} }))

const ORIGIN = 'http://127.0.0.1:8787'
const EMAIL = `${USER}@example.test`

async function passwordFlow({ db, sqlite }: AuthFixture, passwordless: boolean) {
  const password = crypto.randomUUID()
  const nextPassword = crypto.randomUUID()
  sqlite.exec(readKitSchemaSql('0014_better_auth_1_7_additive.sql'))
  let resetToken: string | null = null
  const auth = createBetterAuth({
    database: db,
    secret: crypto.randomUUID() + crypto.randomUUID(),
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    allowLoopbackOrigins: true,
    emailPort: { send: async () => ({ ok: true, transport: 'log' }) },
    emailConfig: {
      productName: 'Example',
      fallbackLocale: 'en',
      resolveRecipientLocale: () => null,
      render({ url }) {
        resetToken = new URL(url).searchParams.get('token')
        return { subject: 'Reset', text: 'Reset', html: '<p>Reset</p>' }
      },
    },
  })
  function post(path: string, body: object, cookie = '') {
    return auth.handler(
      new Request(`${ORIGIN}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
        body: JSON.stringify(body),
      }),
    )
  }

  async function resetPassword(newPassword: string) {
    resetToken = null
    expect(
      (await post('request-password-reset', { email: EMAIL, redirectTo: `${ORIGIN}/reset` }))
        .status,
    ).toBe(200)
    expect(resetToken).toBeTruthy()
    expect((await post('reset-password', { token: resetToken, newPassword })).status).toBe(200)
  }

  if (!passwordless) await resetPassword(password)
  return async (mode: 'password reset' | 'signed-in password change' | 'first password set') => {
    if (mode === 'signed-in password change') {
      const signIn = await post('sign-in/email', { email: EMAIL, password })
      expect(signIn.status).toBe(200)
      const cookie = signIn.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ')
      expect(
        (
          await post(
            'change-password',
            { currentPassword: password, newPassword: nextPassword },
            cookie,
          )
        ).status,
      ).toBe(200)
    } else {
      await resetPassword(nextPassword)
    }
    expect((await post('sign-in/email', { email: EMAIL, password: nextPassword })).status).toBe(200)
  }
}

async function expectRevoked(response: Response) {
  expect.soft(response.status).toBe(400)
  const { error } = (await response.json()) as { error?: string }
  expect.soft(error).toBe('invalid_grant')
}

it.each([
  'password reset',
  'signed-in password change',
  'first password set',
  'disable and re-enable',
] as const)(
  'retires earlier MCP credentials after %s and accepts fresh authorization',
  async (change) => {
    const f = fixture()
    const changePassword =
      change === 'disable and re-enable'
        ? undefined
        : await passwordFlow(f.auth, change === 'first password set')
    const pending = await f.code()
    const old = await f.issue()
    if (change === 'disable and re-enable') {
      f.auth.sqlite.exec(`
        INSERT INTO user (id, name, email, created_at, updated_at) VALUES ('admin', 'Admin', 'admin@example.test', 0, 0);
        INSERT INTO organization (id, name, slug, created_at) VALUES ('org', 'Example', 'example', 0);
        INSERT INTO member (id, organization_id, user_id, created_at)
          VALUES ('actor', 'org', 'admin', 0), ('target', 'org', '${USER}', 0);
      `)
      const db = createDb(f.auth.db, {})
      const readGeneration = async () => {
        const row = await f.auth.db
          .prepare('SELECT credential_generation FROM user WHERE id = ?')
          .bind(USER)
          .first<{ credential_generation: number }>()
        return row?.credential_generation
      }
      const before = await readGeneration()
      expect(typeof before).toBe('number')
      const context = { actorUserId: 'admin', targetUserId: USER, organizationId: 'org' }
      expect(await disableAccount(db, context)).toBe(true)
      const disabled = await readGeneration()
      expect(disabled).toBe(Number(before) + 1)
      expect(await enableAccount(db, context)).toBe(true)
      expect(await readGeneration()).toBe(disabled)
    } else {
      await changePassword?.(change)
    }

    expect.soft((await f.call(old.access_token)).status).toBe(401)
    await expectRevoked(await f.refresh(old.clientId, old.refresh_token))
    await expectRevoked(await f.exchange(pending))
    const fresh = await f.issue()
    expect((await f.call(fresh.access_token)).status).toBe(200)
  },
)

it('refuses legacy codes, refresh tokens and protected requests without a generation', async () => {
  const f = fixture()
  const pending = await f.code({ userId: USER })
  const issued = await f.code({ userId: USER })
  const exchange = await f.exchange(issued, issued.verifier, true)
  expect(exchange.status).toBe(200)
  const { access_token, refresh_token } = (await exchange.json()) as {
    access_token: string
    refresh_token: string
  }
  expect.soft((await f.call(access_token)).status).toBe(401)
  await expectRevoked(await f.refresh(issued.clientId, refresh_token))
  await expectRevoked(await f.exchange(pending))
})

it('preserves independently authorized credentials when refreshing a grant', async () => {
  const f = fixture()
  const pending = await f.code()
  const first = await f.issue()
  const second = await f.issue()
  const refreshed = await f.refresh(first.clientId, first.refresh_token)
  expect(refreshed.status).toBe(200)
  const { access_token } = (await refreshed.json()) as { access_token: string }
  expect((await f.call(access_token)).status).toBe(200)
  expect((await f.call(second.access_token)).status).toBe(200)
  expect((await f.exchange(pending)).status).toBe(200)
})

it('admission rejects consent when the attested generation is no longer current', async () => {
  const f = fixture()
  const clientId = await f.register()
  // The port has attested the generation with the session; it changes before admission reads it.
  f.auth.setBeforeBatch(() => {
    f.auth.setBeforeBatch(() => {})
    f.auth.sqlite
      .prepare('UPDATE user SET credential_generation = credential_generation + 1 WHERE id = ?')
      .run(USER)
  })
  const before = f.auth.budget.count
  const refused = await f.fetch(new Request(await authorizeUrl(clientId)))
  expect(refused.status).toBe(401)
  expect(refused.headers.get('location')).toBeNull()
  expect(f.auth.budget.count - before).toBe(1)
  expect((await f.kv.list({ prefix: 'grant:' })).keys).toEqual([])

  // A new resolution attests the current generation, and its grant works end to end.
  const fresh = await f.issue()
  expect((await f.call(fresh.access_token)).status).toBe(200)
  const refreshed = await f.refresh(fresh.clientId, fresh.refresh_token)
  expect(refreshed.status).toBe(200)
})
