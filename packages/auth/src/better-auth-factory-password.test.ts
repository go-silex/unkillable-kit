import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { createBetterAuth } from './better-auth-factory'
import { type BetterAuthHandlerEnv, createBetterAuthHandler } from './policy/better-auth-handler'

const origin = 'https://auth.example.test'

function setup(disablePasswordAuth?: boolean) {
  const send = vi.fn(async () => ({ ok: true as const, transport: 'log' as const }))
  const database = {
    prepare: () => {
      throw new Error('unexpected database access')
    },
  }
  const auth = createBetterAuth({
    database,
    secret: 'x'.repeat(40),
    baseURL: origin,
    trustedOrigins: [origin],
    allowPublicSignup: true,
    disablePasswordAuth,
    emailPort: { send },
    emailConfig: {
      productName: 'Test',
      fallbackLocale: 'en',
      resolveRecipientLocale: () => undefined,
    },
  })
  return { auth, send }
}

const routes = [
  ['POST', '/sign-in/email'],
  ['POST', '/sign-up/email'],
  ['POST', '/request-password-reset'],
  ['POST', '/reset-password'],
  ['GET', '/reset-password/token'],
  ['POST', '/change-password'],
  ['POST', '/verify-password'],
  ['POST', '//SIGN-IN//EMAIL/'],
] as const

function request(method: string, path: string) {
  return new Request(`${origin}/api/auth${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin },
    ...(method === 'POST' ? { body: '{}' } : {}),
  })
}

describe('password authentication mode', () => {
  it('unmounts password endpoints before routing, including public signup and reset mail', async () => {
    const { auth, send } = setup(true)
    for (const [method, path] of routes) {
      expect((await auth.handler(request(method, path))).status, path).toBe(404)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('unmounts before the shared handler requires a database or normalizes responses', async () => {
    const { auth } = setup(true)
    const app = new Hono<BetterAuthHandlerEnv>()
    app.use('*', async (c, next) => {
      c.set('betterAuth', auth)
      await next()
    })
    app.all('/api/auth/*', createBetterAuthHandler())
    app.onError(
      (error) => new Response(null, { status: 'status' in error ? Number(error.status) : 500 }),
    )
    for (const [method, path] of routes.slice(0, -1)) {
      expect((await app.fetch(request(method, path))).status, path).toBe(404)
    }
  })

  it('keeps password and magic-link endpoints routed in the default mode', async () => {
    const { auth } = setup()
    for (const path of [
      '/sign-in/email',
      '/sign-up/email',
      '/request-password-reset',
      '/sign-in/magic-link',
    ]) {
      expect((await auth.handler(request('POST', path))).status, path).not.toBe(404)
    }
  })

  it('keeps magic-link routed when password authentication is disabled', async () => {
    const { auth } = setup(true)
    expect((await auth.handler(request('POST', '/sign-in/magic-link'))).status).not.toBe(404)
  })
})
