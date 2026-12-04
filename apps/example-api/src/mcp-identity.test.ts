import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app'
import { DEMO_EMAIL, DEMO_PASSWORD } from './seed/demo-data'
import { isAllowedMcpResumeUrl, resetIdentityTickets } from './services/mcp-identity-ticket'
import { loginCookie, seedDemoEnv, sessionHeaders } from './test/api-fixture'
import { captureMail, resetTokenFromLink } from './test/mail-capture'
import { createMemoryEnv } from './test/memory-env'

const ORIGIN = 'http://localhost:5173'
const RESUME = 'http://127.0.0.1:8788/authorize?client_id=c1&state=s1'

async function loginAs(app: ReturnType<typeof createApp>, env: ReturnType<typeof createMemoryEnv>) {
  await seedDemoEnv(env, { notes: false, environment: 'test' })
  return loginCookie(app, env, DEMO_EMAIL, DEMO_PASSWORD, ORIGIN)
}

describe('MCP identity ticket', () => {
  afterEach(() => {
    resetIdentityTickets()
  })

  it('allowlists only loopback /authorize resumes', () => {
    expect(isAllowedMcpResumeUrl(RESUME)?.pathname).toBe('/authorize')
    expect(isAllowedMcpResumeUrl('https://evil.example/authorize')).toBeNull()
    expect(isAllowedMcpResumeUrl('http://127.0.0.1:8788/mcp')).toBeNull()
  })

  it('logged-out GET redirects to login and does not mint', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const res = await app.request(
      `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
      {},
      env,
    )
    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location') ?? '')
    expect(location.pathname).toBe('/login')
    expect(location.searchParams.get('next')).toBe(
      `/mcp-oauth/resume?r=${encodeURIComponent(RESUME)}`,
    )
  })

  it('session mints a one-time ticket; redeem returns userId; second redeem fails', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const cookie = await loginAs(app, env)
    const start = await app.request(
      `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
      { headers: { cookie } },
      env,
    )
    expect(start.status).toBe(302)
    const location = start.headers.get('location') ?? ''
    expect(location.startsWith('http://127.0.0.1:8788/authorize')).toBe(true)
    const ticket = new URL(location).searchParams.get('mcp_identity_ticket')
    expect(ticket).toBeTruthy()
    expect(ticket).toMatch(/^mct_/)

    const redeemed = await app.request(
      '/api/mcp-identity/ticket/redeem',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      },
      env,
    )
    expect(redeemed.status).toBe(200)
    const body = (await redeemed.json()) as {
      userId: string
      email?: string
      credentialGeneration?: number
    }
    expect(body.userId).toBeTruthy()
    expect(body.email).toBe(DEMO_EMAIL)
    const current = await env.DB.prepare('SELECT credential_generation FROM user WHERE id = ?')
      .bind(body.userId)
      .first<{ credential_generation: number }>()
    expect(body.credentialGeneration).toBe(current?.credential_generation)
    expect(JSON.stringify(body)).not.toMatch(/sk_/)
    expect(JSON.stringify(body)).not.toMatch(/access_token/)

    const again = await app.request(
      '/api/mcp-identity/ticket/redeem',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      },
      env,
    )
    expect(again.status).toBe(401)
  })

  it.each(['password reset', 'signed-in password change'] as const)(
    'retires earlier tickets after a %s but accepts a new ticket',
    async (change) => {
      const app = createApp()
      const env = createMemoryEnv()
      const cookie = await loginAs(app, env)
      const newPassword = `${DEMO_PASSWORD}-updated`
      const post = (path: string, body: object, cookie = '') =>
        app.request(
          path,
          { method: 'POST', headers: sessionHeaders(cookie), body: JSON.stringify(body) },
          env,
        )
      const mint = async (session: string) => {
        const response = await app.request(
          `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
          { headers: { cookie: session } },
          env,
        )
        expect(response.status).toBe(302)
        const ticket = new URL(response.headers.get('location')!).searchParams.get(
          'mcp_identity_ticket',
        )
        expect(ticket).toMatch(/^mct_/)
        return ticket
      }
      const redeem = (ticket: string | null) => post('/api/mcp-identity/ticket/redeem', { ticket })
      const earlier = await mint(cookie)

      if (change === 'password reset') {
        const mail = captureMail()
        const request = await post('/api/auth/request-password-reset', {
          email: DEMO_EMAIL,
          redirectTo: `${ORIGIN}/reset-password`,
        })
        expect(request.status).toBe(200)
        const token = resetTokenFromLink(mail.link(DEMO_EMAIL, 'Reset link'))
        expect((await post('/api/auth/reset-password', { newPassword, token })).status).toBe(200)
      } else {
        const changed = await post(
          '/api/auth/change-password',
          { currentPassword: DEMO_PASSWORD, newPassword, revokeOtherSessions: false },
          cookie,
        )
        expect(changed.status).toBe(200)
      }

      const denied = await redeem(earlier)
      expect(denied.status).toBe(401)
      expect(await denied.json()).toMatchObject({
        error: { code: 'UNAUTHORIZED', message: 'Invalid or expired identity ticket' },
      })
      const freshCookie = await loginCookie(app, env, DEMO_EMAIL, newPassword, ORIGIN)
      const redeemed = await redeem(await mint(freshCookie))
      expect(redeemed.status).toBe(200)
      expect(await redeemed.json()).toMatchObject({ email: DEMO_EMAIL })
    },
  )

  it('returns a generic 503 without issuing a ticket if the generation lookup fails', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const cookie = await loginAs(app, env)
    const read = env.DB.batch.bind(env.DB)
    const batch = vi
      .spyOn(env.DB, 'batch')
      .mockImplementationOnce(read)
      .mockRejectedValueOnce(new Error('private D1 failure'))

    const response = await app.request(
      `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
      { headers: { cookie } },
      env,
    )
    expect(batch).toHaveBeenCalledTimes(2)
    expect(response.status).toBe(503)
    expect(response.headers.get('location')).toBeNull()
    expect(await response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
      requestId: expect.any(String),
    })
  })

  it('mints a ticket only with the generation read in the same statement as the session', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const cookie = await loginAs(app, env)
    const read = env.DB.batch.bind(env.DB)
    let reads = 0
    vi.spyOn(env.DB, 'batch').mockImplementation(async (statements) => {
      reads += 1
      if (reads === 2) {
        // The state a password reset leaves: no session for the User, then a new generation.
        await env.DB.prepare(
          'DELETE FROM session WHERE user_id = (SELECT id FROM user WHERE email = ?)',
        )
          .bind(DEMO_EMAIL)
          .run()
        await env.DB.prepare(
          "UPDATE account SET password = 'reset' WHERE user_id = (SELECT id FROM user WHERE email = ?)",
        )
          .bind(DEMO_EMAIL)
          .run()
      }
      return read(statements)
    })

    const response = await app.request(
      `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
      { headers: { cookie } },
      env,
    )
    expect(reads).toBe(2)
    expect(response.status).toBe(401)
    expect(response.headers.get('location')).toBeNull()
  })

  it('Bearer sk_ is not a session and cannot mint a ticket', async () => {
    const app = createApp()
    const env = createMemoryEnv()
    const res = await app.request(
      `/api/mcp-identity/ticket?resume=${encodeURIComponent(RESUME)}`,
      { headers: { authorization: 'Bearer sk_not_a_session' } },
      env,
    )
    expect(res.status).toBe(401)
  })
})
