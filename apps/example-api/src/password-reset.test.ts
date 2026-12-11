import { RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC, resetPasswordIdentifier } from '@kit/auth/factory'
import { baAccount, baSession, baUser, baVerification } from '@kit/auth/schema'
import { countD1RoundTrips } from '@kit/db/testing'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEMO_EMAIL, DEMO_PASSWORD } from './services/auth'
import { createSeededDemoApi, loginCookie } from './test/api-fixture'
import {
  captureMail,
  expectTokenAbsentFromVerification,
  resetTokenFromLink,
} from './test/mail-capture'

const ORIGIN = 'http://localhost:5173'

const BA_ENV = {
  BETTER_AUTH_SECRET: 'test-better-auth-secret-at-least-32!!',
  BETTER_AUTH_URL: 'http://localhost:8787',
  ALLOW_PUBLIC_SIGNUP: 'true',
  ENVIRONMENT: 'test',
  CORS_ORIGINS: ORIGIN,
}

async function seedEnv() {
  return createSeededDemoApi({ env: BA_ENV, seed: { notes: false, environment: 'test' } })
}

async function expectInvalidToken(response: Response) {
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    code: 'INVALID_TOKEN',
    message: expect.any(String),
  })
}

describe('password reset (B3 S3)', () => {
  afterEach(() => vi.useRealTimers())

  it('request for known email returns generic success and stores token', async () => {
    const { app, env, db } = await seedEnv()
    const mail = captureMail()
    const res = await app.request(
      '/api/auth/request-password-reset',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({
          email: DEMO_EMAIL,
          redirectTo: `${ORIGIN}/reset-password`,
        }),
      },
      env,
    )
    expect(res.status).toBeLessThan(400)
    const body = (await res.json()) as { status?: boolean; message?: string }
    expect(body.status).toBe(true)
    const token = resetTokenFromLink(mail.link(DEMO_EMAIL, 'Reset link'))
    await expectTokenAbsentFromVerification(db, token)
    const rows = await db.select().from(baVerification)
    const identifier = await resetPasswordIdentifier(token)
    expect(rows.some((row) => row.identifier === identifier)).toBe(true)
  })

  it('request for unknown email still returns generic success (no enumeration)', async () => {
    const { app, env } = await seedEnv()
    const res = await app.request(
      '/api/auth/request-password-reset',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({
          email: 'nobody-exists@kit.local',
          redirectTo: `${ORIGIN}/reset-password`,
        }),
      },
      env,
    )
    expect(res.status).toBeLessThan(400)
    const body = (await res.json()) as { status?: boolean; message?: string }
    expect(body.status).toBe(true)
    expect(body.message).toMatch(/email/i)
  })

  it('reset with token → new password works; old fails; token single-use', async () => {
    const { app, env, db } = await seedEnv()
    const mail = captureMail()
    const oldCookie = await loginCookie(app, env, DEMO_EMAIL, DEMO_PASSWORD, ORIGIN)
    expect(
      (await app.request('/api/me', { headers: { cookie: oldCookie, Origin: ORIGIN } }, env))
        .status,
    ).toBe(200)
    const other = await seedEnv()
    const otherCredential = await other.db
      .select()
      .from(baAccount)
      .where(eq(baAccount.userId, 'user_demo'))
      .get()
    const req = await app.request(
      '/api/auth/request-password-reset',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({
          email: DEMO_EMAIL,
          redirectTo: `${ORIGIN}/reset-password`,
        }),
      },
      env,
    )
    expect(req.status).toBeLessThan(400)
    const token = resetTokenFromLink(mail.link(DEMO_EMAIL, 'Reset link'))
    await expectTokenAbsentFromVerification(db, token)

    const newPassword = 'new-demo-password-xyz'
    const reset = await app.request(
      '/api/auth/reset-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ newPassword, token }),
      },
      env,
    )
    expect(reset.status).toBeLessThan(400)
    expect(
      (await app.request('/api/me', { headers: { cookie: oldCookie, Origin: ORIGIN } }, env))
        .status,
    ).toBe(401)
    const oldSession = await app.request(
      '/api/auth/get-session',
      { headers: { cookie: oldCookie, Origin: ORIGIN } },
      env,
    )
    expect(await oldSession.json()).toBeNull()

    const oldLogin = await app.request(
      '/api/auth/sign-in/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ email: DEMO_EMAIL, password: DEMO_PASSWORD }),
      },
      env,
    )
    expect(oldLogin.status).toBeGreaterThanOrEqual(400)

    const newLogin = await app.request(
      '/api/auth/sign-in/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ email: DEMO_EMAIL, password: newPassword }),
      },
      env,
    )
    expect(newLogin.status).toBeLessThan(400)
    const newCookie = newLogin.headers.get('set-cookie')
    expect(newCookie).toBeTruthy()
    expect(
      (await app.request('/api/me', { headers: { cookie: newCookie!, Origin: ORIGIN } }, env))
        .status,
    ).toBe(200)

    const otherLogin = await other.app.request(
      '/api/auth/sign-in/email',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ email: DEMO_EMAIL, password: DEMO_PASSWORD }),
      },
      other.env,
    )
    expect(otherLogin.status).toBeLessThan(400)
    const otherCredentialAfter = await other.db
      .select()
      .from(baAccount)
      .where(eq(baAccount.userId, 'user_demo'))
      .get()
    expect(otherCredentialAfter?.password).toBe(otherCredential?.password)

    const reuse = await app.request(
      '/api/auth/reset-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ newPassword: 'another-password-1', token }),
      },
      env,
    )
    await expectInvalidToken(reuse)
  })

  it('unmounts password routes without using an existing credential, reset link or session', async () => {
    const { app, env, db } = await seedEnv()
    const headers = { 'content-type': 'application/json', Origin: ORIGIN }
    const post = (body: object, cookie?: string) => ({
      method: 'POST',
      headers: cookie ? { ...headers, cookie } : headers,
      body: JSON.stringify(body),
    })
    const cookie = await loginCookie(app, env, DEMO_EMAIL, DEMO_PASSWORD, ORIGIN)
    const mail = captureMail()
    const redirectTo = `${ORIGIN}/reset-password`
    const requestReset = post({ email: DEMO_EMAIL, redirectTo })
    const issued = await app.request('/api/auth/request-password-reset', requestReset, env)
    expect(issued.status).toBe(200)
    const token = resetTokenFromLink(mail.link(DEMO_EMAIL, 'Reset link'))

    const sessionBefore = await db.select().from(baSession)
    const credentialsBefore = await db.select().from(baAccount)
    const verificationBefore = await db.select().from(baVerification)
    const passwordOff = { ...env, DISABLE_PASSWORD_AUTH: 'true' }
    const query = new URLSearchParams({ callbackURL: redirectTo })
    const newPassword = crypto.randomUUID()
    const email = 'new-user@example.test'
    const routes: [label: string, path: string, init: RequestInit][] = [
      ['sign-in', 'sign-in/email', post({ email: DEMO_EMAIL, password: DEMO_PASSWORD })],
      ['sign-up', 'sign-up/email', post({ email, password: newPassword, name: 'New User' })],
      ['request reset', 'request-password-reset', requestReset],
      ['reset callback', `reset-password/${token}?${query}`, { headers }],
      ['reset', 'reset-password', post({ token, newPassword })],
      ['change', 'change-password', post({ currentPassword: DEMO_PASSWORD, newPassword }, cookie)],
    ]
    for (const [label, path, init] of routes) {
      const measured = countD1RoundTrips(env.DB)
      const response = await app.request(`/api/auth/${path}`, init, {
        ...passwordOff,
        DB: measured.db,
      })
      expect(response.status, label).toBe(404)
      expect(response.headers.has('set-cookie'), label).toBe(false)
      measured.assertAtMost(label, 1)
    }

    expect(await db.select().from(baAccount)).toEqual(credentialsBefore)
    expect(await db.select().from(baSession)).toEqual(sessionBefore)
    expect(await db.select().from(baVerification)).toEqual(verificationBefore)
    expect(await db.select().from(baUser).where(eq(baUser.email, email)).get()).toBeUndefined()
    const me = await app.request('/api/me', { headers: { cookie, Origin: ORIGIN } }, passwordOff)
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ subject: 'user_demo' })
  })

  it.each(['expired', 'unknown'] as const)('returns INVALID_TOKEN for %s tokens', async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const now = Date.UTC(2026, 0, 1, 0, 1)
    vi.setSystemTime(now)
    const { app, env } = await seedEnv()
    let token = 'unknown'
    if (kind === 'expired') {
      const mail = captureMail()
      const issued = await app.request(
        '/api/auth/request-password-reset',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: ORIGIN },
          body: JSON.stringify({ email: DEMO_EMAIL, redirectTo: `${ORIGIN}/reset-password` }),
        },
        env,
      )
      expect(issued.status).toBe(200)
      token = resetTokenFromLink(mail.link(DEMO_EMAIL, 'Reset link'))
      vi.setSystemTime(now + (RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC + 1) * 1000)
    }
    const reset = await app.request(
      '/api/auth/reset-password',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: ORIGIN },
        body: JSON.stringify({ newPassword: DEMO_PASSWORD, token }),
      },
      env,
    )
    await expectInvalidToken(reset)
  })

  it('request-password-reset is rate limited', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 1))

    const { app, env } = await seedEnv()
    let lastStatus = 200
    for (let i = 0; i < 25; i++) {
      const res = await app.request(
        '/api/auth/request-password-reset',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Origin: ORIGIN,
            'cf-connecting-ip': '203.0.113.50',
          },
          body: JSON.stringify({
            email: DEMO_EMAIL,
            redirectTo: `${ORIGIN}/reset-password`,
          }),
        },
        env,
      )
      lastStatus = res.status
      if (res.status === 429) break
    }
    expect(lastStatus).toBe(429)
  })
})
