import { AppError } from '@kit/core'
import { countD1RoundTrips, createSqliteD1 } from '@kit/db/testing'
import type { EmailPort } from '@kit/email'
import Database from 'better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest'
import { MAGIC_LINK_EXPIRES_IN_SEC, RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC } from './auth-email'
import { getBetterAuthSecret } from './better-auth-env'
import { createBetterAuth } from './better-auth-factory'
import { betterAuthDrizzleSchema } from './better-auth-schema'
import type { OidcProviderConfig } from './oidc/oidc-config'
import { requestSessionCookie } from './request/effective-session-cookie'

const SECRET = 'test-better-auth-secret-xxxxxxxx32c!!'
const emailConfig = {
  productName: 'Acme',
  fallbackLocale: 'en' as const,
  resolveRecipientLocale: () => undefined,
}

type BaAuth = ReturnType<typeof createBetterAuth> & {
  options: {
    secret?: string
    baseURL?: string
    emailAndPassword?: {
      enabled?: boolean
      disableSignUp?: boolean
      resetPasswordTokenExpiresIn?: number
      sendResetPassword?: (i: {
        user: { email: string }
        url: string
        token: string
      }) => Promise<void>
    }
    advanced?: {
      useSecureCookies?: boolean
      cookies?: { session_token?: unknown }
    }
    plugins?: { id: string; options?: Record<string, unknown> }[]
    rateLimit?: { enabled?: boolean }
    databaseHooks: {
      session: {
        create: {
          before: (session: {
            userId: string
          }) => Promise<{ data: { credentialGeneration: number } }>
          after: (session: { userId: string }) => Promise<void>
        }
      }
    }
  }
}

function stubD1() {
  const stmt = {
    bind: (..._values: unknown[]) => stmt,
    first: async () => null,
    run: async () => ({}),
    all: async () => ({}),
    raw: async <T = unknown>(): Promise<T[][]> => [],
  }
  return { prepare: (_query: string) => stmt }
}

const userTable = (name: string) =>
  sqliteTable(name, {
    id: text('id').primaryKey(),
    disabled: integer('disabled', { mode: 'boolean' }).notNull(),
    credentialGeneration: integer('credential_generation').notNull(),
  }) as unknown as typeof betterAuthDrizzleSchema.user

/**
 * An isolated in-memory database holding only the given DDL, closed when the test finishes:
 * the default Better Auth tables do not exist, so reading them fails with "no such table".
 */
function sqliteFixture(...ddl: string[]) {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  for (const statement of ddl) sqlite.exec(statement)
  return { sqlite, reads: countD1RoundTrips(createSqliteD1(sqlite)) }
}

function factory(overrides: Partial<Parameters<typeof createBetterAuth>[0]> = {}): BaAuth {
  return createBetterAuth({
    database: stubD1(),
    secret: SECRET,
    baseURL: 'http://localhost:8787',
    trustedOrigins: ['http://localhost:5173'],
    allowLoopbackOrigins: true,
    emailConfig,
    emailPort: { send: vi.fn(async () => ({ ok: true, transport: 'log' })) },
    schema: betterAuthDrizzleSchema,
    ...overrides,
  } as Parameters<typeof createBetterAuth>[0]) as BaAuth
}

describe('createBetterAuth', () => {
  it('queries account state through the custom schema on the supplied D1 binding', async () => {
    const { sqlite, reads } = sqliteFixture(
      'CREATE TABLE custom_user (id TEXT PRIMARY KEY, disabled INTEGER NOT NULL, credential_generation INTEGER NOT NULL)',
    )
    const insertUser = sqlite.prepare('INSERT INTO custom_user VALUES (?, 0, ?)')
    insertUser.run('user-other', 2)
    insertUser.run('user-custom', 7)
    const auth = factory({
      database: reads.db,
      schema: { ...betterAuthDrizzleSchema, user: userTable('custom_user') },
    })
    await expect(
      auth.options.databaseHooks.session.create.before({ userId: 'user-custom' }),
    ).resolves.toEqual({ data: { credentialGeneration: 7 } })
    expect(reads.count).toBe(1)
  })

  it('passes the signed-in User to the first-session callback', async () => {
    const onFirstSession = vi.fn(async () => {})
    const hook = factory({ onFirstSession }).options.databaseHooks.session.create
    await hook.after({ userId: 'user-1' })
    expect(onFirstSession).toHaveBeenCalledWith({ userId: 'user-1' })
  })

  it('rejects session creation generically when no active User can be found', async () => {
    const before = factory().options.databaseHooks.session.create.before
    await expect(before({ userId: 'user-1' })).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { message: 'Invalid email or password' },
    })
  })

  it('fail-closed defaults: signup off, secure cookies, kit TTLs, org+magic plugins', () => {
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({ emailPort: { send } })
    expect(auth.options.emailAndPassword?.enabled).toBe(true)
    expect(auth.options.emailAndPassword?.disableSignUp).toBe(true)
    expect(auth.options.emailAndPassword?.resetPasswordTokenExpiresIn).toBe(
      RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC,
    )
    expect(auth.options.advanced).toMatchObject({
      useSecureCookies: false,
      cookiePrefix: '__Host-better-auth',
      defaultCookieAttributes: { secure: true, path: '/' },
    })
    expect(auth.options.advanced?.cookies?.session_token).toEqual({
      name: '__Host-kit_session',
      attributes: { httpOnly: true, sameSite: 'lax', path: '/', secure: true },
    })
    const ids = auth.options.plugins?.map((p: { id: string }) => p.id)
    expect(ids).toEqual(['kit-redirect-targets', 'organization', 'magic-link'])
    const magic = auth.options.plugins?.find((p: { id: string }) => p.id === 'magic-link') as {
      options?: { expiresIn?: number; disableSignUp?: boolean }
    }
    expect(magic?.options?.expiresIn).toBe(MAGIC_LINK_EXPIRES_IN_SEC)
    expect(magic?.options?.disableSignUp).toBe(true)
    expect(send).not.toHaveBeenCalled()
  })

  it('omits magic-link and reset send when emailPort is absent', () => {
    const auth = factory({ emailPort: undefined, emailConfig: undefined })
    expect(auth.options.plugins?.map((p: { id: string }) => p.id)).toEqual([
      'kit-redirect-targets',
      'organization',
    ])
    expect(auth.options.emailAndPassword?.sendResetPassword).toBeUndefined()
  })

  it('allowPublicSignup true enables password + magic-link sign-up', () => {
    const auth = factory({ allowPublicSignup: true })
    expect(auth.options.emailAndPassword?.disableSignUp).toBe(false)
    const magic = auth.options.plugins?.find((p: { id: string }) => p.id === 'magic-link') as {
      options?: { disableSignUp?: boolean }
    }
    expect(magic?.options?.disableSignUp).toBe(false)
  })

  it('rejects short and kit-placeholder secrets', () => {
    expect(() => factory({ secret: 'short' })).toThrow(AppError)
    expect(() => factory({ secret: 'dev-better-auth-secret-change-me-32c!!' })).toThrow(AppError)
  })

  it('accepts kit placeholder only when allowKitPlaceholderSecret is set', () => {
    const secret = getBetterAuthSecret({ ENVIRONMENT: 'development' })
    expect(() => factory({ secret })).toThrow(AppError)
    const auth = factory({ secret, allowKitPlaceholderSecret: true })
    expect(typeof auth.handler).toBe('function')
  })

  it('rejects wildcard / glob / null / empty trustedOrigins even if corsAllowlist is skipped', () => {
    expect(() => factory({ trustedOrigins: ['*'] })).toThrow(/glob|\*/)
    expect(() => factory({ trustedOrigins: ['https://*'] })).toThrow(/glob/)
    expect(() => factory({ trustedOrigins: ['https://*.example.com'] })).toThrow(/glob/)
    expect(() => factory({ trustedOrigins: ['https://app.example.com', 'null'] })).toThrow(/null/)
    expect(() => factory({ trustedOrigins: [] })).toThrow(/never empty/)
    expect(() => factory({ trustedOrigins: ['  ', ''] })).toThrow(/never empty/)
  })

  it('rejects loopback trustedOrigins unless allowLoopbackOrigins is set', () => {
    expect(() =>
      factory({
        trustedOrigins: ['http://localhost:5173'],
        allowLoopbackOrigins: false,
      }),
    ).toThrow(/loopback/)
    expect(() =>
      createBetterAuth({
        database: stubD1(),
        secret: SECRET,
        baseURL: 'https://api.example.com',
        trustedOrigins: ['http://127.0.0.1:5173'],
        emailConfig,
        emailPort: { send: vi.fn(async () => ({ ok: true, transport: 'log' })) },
        schema: betterAuthDrizzleSchema,
      }),
    ).toThrow(/loopback/)
    expect(() =>
      factory({
        trustedOrigins: ['https://app.example.com', 'http://localhost:5173'],
        allowLoopbackOrigins: false,
      }),
    ).toThrow(/loopback/)
    expect(() =>
      factory({
        trustedOrigins: ['http://127.0.0.2:5173'],
        allowLoopbackOrigins: false,
      }),
    ).toThrow(/loopback/)
    const auth = factory({
      trustedOrigins: ['https://app.example.com'],
      allowLoopbackOrigins: false,
    })
    expect(typeof auth.handler).toBe('function')
  })

  it('invokes emailPort.send from reset + magic handlers', async () => {
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({ emailPort: { send } })
    await auth.options.emailAndPassword?.sendResetPassword?.({
      user: { email: 'a@b.c' },
      url: 'http://localhost:8787/api/auth/reset-password/tok?callbackURL=http%3A%2F%2Flocalhost%3A8787%2Freset-password',
      token: 'tok',
    })
    const magic = auth.options.plugins?.find((p: { id: string }) => p.id === 'magic-link') as {
      options?: { sendMagicLink?: (i: { email: string; url: string }) => Promise<void> }
    }
    await magic?.options?.sendMagicLink?.({
      email: 'a@b.c',
      url: 'http://localhost:8787/api/auth/magic-link/verify?token=x',
    })
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('emails the redirect page with the token in its query, preserving other parameters', async () => {
    const send = vi.fn(async (_message: Parameters<EmailPort['send']>[0]) => ({
      ok: true,
      transport: 'log',
    }))
    const auth = factory({ emailPort: { send } })
    const redirectTo = 'http://localhost:8787/reset-password?next=%2Fhome&token=old#section'
    await auth.options.emailAndPassword?.sendResetPassword?.({
      user: { email: 'a@b.c' },
      url: `http://localhost:8787/api/auth/reset-password/secret?callbackURL=${encodeURIComponent(redirectTo)}`,
      token: 'secret',
    })
    const message = send.mock.calls[0]?.[0]
    expect(message?.text).toContain(
      'http://localhost:8787/reset-password?next=%2Fhome&token=secret#section',
    )
    expect(message?.text).not.toContain('/reset-password/secret')
  })

  it('silently skips reset email when redirectTo is missing', async () => {
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({ emailPort: { send } })
    await expect(
      auth.options.emailAndPassword?.sendResetPassword?.({
        user: { email: 'a@b.c' },
        url: 'http://localhost:8787/api/auth/reset-password/secret?callbackURL=',
        token: 'secret',
      }),
    ).resolves.toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('does not email an untrusted redirect target', async () => {
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({ emailPort: { send } })
    await expect(
      auth.options.emailAndPassword?.sendResetPassword?.({
        user: { email: 'a@b.c' },
        url: 'http://localhost:8787/api/auth/reset-password/secret?callbackURL=https%3A%2F%2Fevil.test%2Freset',
        token: 'secret',
      }),
    ).rejects.toThrow(/EMAIL_TOKEN_HREF_INVALID/)
    expect(send).not.toHaveBeenCalled()
  })

  it('requires the email port and configuration together at runtime', () => {
    expect(() => factory({ emailConfig: undefined })).toThrow(/emailConfig is required/)
    expect(() => factory({ emailPort: undefined })).toThrow(/emailPort is required/)
  })

  it.each([null, false, 'template'])(
    'rejects a non-function email renderer (%s) at startup',
    (render) => {
      expect(() => factory({ emailConfig: { ...emailConfig, render: render as never } })).toThrow(
        'emailConfig.render must be a function when configured',
      )
    },
  )

  it('requires the email port and configuration together in the options type', () => {
    const base = {
      database: stubD1(),
      secret: SECRET,
      baseURL: 'https://api.example.com',
      trustedOrigins: [],
    }
    const emailPort = { send: vi.fn(async () => ({ ok: true, transport: 'log' })) }
    type Options = Parameters<typeof createBetterAuth>[0]
    type Base = typeof base
    type Port = typeof emailPort
    type Config = typeof emailConfig
    expectTypeOf<Base extends Options ? true : false>().toEqualTypeOf<true>()
    expectTypeOf<
      Base & { emailPort: Port; emailConfig: Config } extends Options ? true : false
    >().toEqualTypeOf<true>()
    expectTypeOf<Base & { emailPort: Port } extends Options ? true : false>().toEqualTypeOf<false>()
    expectTypeOf<
      Base & { emailConfig: Config } extends Options ? true : false
    >().toEqualTypeOf<false>()
  })

  it('uses the recipient locale resolver in both handlers', async () => {
    const send = vi.fn(async (_message: Parameters<EmailPort['send']>[0]) => ({
      ok: true,
      transport: 'log',
    }))
    const resolveRecipientLocale = vi.fn((email: string) =>
      email === 'fr@example.com' ? ('fr' as const) : undefined,
    )
    const auth = factory({
      emailPort: { send },
      emailConfig: { productName: 'Acme', fallbackLocale: 'en', resolveRecipientLocale },
    })
    await auth.options.emailAndPassword?.sendResetPassword?.({
      user: { email: 'fr@example.com' },
      url: 'http://localhost:8787/api/auth/reset-password/tok?callbackURL=http%3A%2F%2Flocalhost%3A8787%2Freset-password',
      token: 'tok',
    })
    const magic = auth.options.plugins?.find((p: { id: string }) => p.id === 'magic-link') as {
      options?: { sendMagicLink?: (i: { email: string; url: string }) => Promise<void> }
    }
    await magic?.options?.sendMagicLink?.({
      email: 'en@example.com',
      url: 'http://localhost:8787/api/auth/magic-link/verify?token=x',
    })
    expect(resolveRecipientLocale.mock.calls).toEqual([['fr@example.com'], ['en@example.com']])
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      to: 'fr@example.com',
      subject: expect.stringContaining('Acme'),
    })
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      to: 'en@example.com',
      subject: expect.stringMatching(/sign in/i),
    })
  })

  it('passes the configured lifetimes and validated links to the renderer in both handlers', async () => {
    const message = { subject: 'Custom subject', text: 'Custom text', html: '<p>Custom HTML</p>' }
    const render = vi.fn(async () => message)
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({
      emailPort: { send },
      emailConfig: {
        ...emailConfig,
        resolveRecipientLocale: async (email) => (email === 'fr@example.com' ? 'fr' : 'de'),
        render,
      },
      magicLinkExpiresIn: 120,
      resetPasswordTokenExpiresIn: 900,
    })
    await auth.options.emailAndPassword?.sendResetPassword?.({
      user: { email: 'fr@example.com' },
      url: 'http://localhost:8787/api/auth/reset-password/tok?callbackURL=http%3A%2F%2Flocalhost%3A5173%2Freset-password',
      token: 'tok',
    })
    const magic = auth.options.plugins?.find((plugin) => plugin.id === 'magic-link') as {
      options?: { sendMagicLink?: (input: { email: string; url: string }) => Promise<void> }
    }
    const magicUrl = 'http://localhost:8787/api/auth/magic-link/verify?token=x'
    await magic?.options?.sendMagicLink?.({ email: 'en@example.com', url: magicUrl })

    expect(render.mock.calls).toEqual([
      [
        {
          kind: 'reset-password',
          to: 'fr@example.com',
          url: 'http://localhost:5173/reset-password?token=tok',
          locale: 'fr',
          productName: 'Acme',
          expiresInSec: 900,
        },
      ],
      [
        {
          kind: 'magic-link',
          to: 'en@example.com',
          url: magicUrl,
          locale: 'en',
          productName: 'Acme',
          expiresInSec: 120,
        },
      ],
    ])
    expect(send.mock.calls).toEqual([
      [{ to: 'fr@example.com', ...message }],
      [{ to: 'en@example.com', ...message }],
    ])
  })

  it('uses default token lifetimes for zero overrides in both renderer calls', async () => {
    const render = vi.fn(() => ({ subject: 'Subject', text: 'Text', html: '' }))
    const auth = factory({
      emailConfig: { ...emailConfig, render },
      magicLinkExpiresIn: 0,
      resetPasswordTokenExpiresIn: 0,
    })
    await auth.options.emailAndPassword?.sendResetPassword?.({
      user: { email: 'recipient@example.com' },
      url: 'http://localhost:8787/api/auth/reset-password/tok?callbackURL=http%3A%2F%2Flocalhost%3A5173%2Freset-password',
      token: 'tok',
    })
    const magic = auth.options.plugins?.find((plugin) => plugin.id === 'magic-link') as {
      options?: {
        expiresIn?: number
        sendMagicLink?: (input: { email: string; url: string }) => Promise<void>
      }
    }
    await magic?.options?.sendMagicLink?.({
      email: 'recipient@example.com',
      url: 'http://localhost:8787/api/auth/magic-link/verify?token=x',
    })

    expect(render.mock.calls).toEqual([
      [expect.objectContaining({ kind: 'reset-password', expiresInSec: 3600 })],
      [expect.objectContaining({ kind: 'magic-link', expiresInSec: 300 })],
    ])
    expect(auth.options.emailAndPassword?.resetPasswordTokenExpiresIn).toBe(3600)
    expect(magic.options?.expiresIn).toBe(300)
  })

  it('does not allowlist a request-derived baseURL host', async () => {
    const send = vi.fn(async () => ({ ok: true, transport: 'log' }))
    const auth = factory({
      baseURL: 'https://evil.test',
      trustedOrigins: ['https://app.example.com'],
      allowLoopbackOrigins: false,
      requestDerivedBaseURL: true,
      emailPort: { send },
    })
    const magic = auth.options.plugins?.find((p: { id: string }) => p.id === 'magic-link') as {
      options?: { sendMagicLink?: (i: { email: string; url: string }) => Promise<void> }
    }
    await expect(
      magic?.options?.sendMagicLink?.({
        email: 'a@b.c',
        url: 'https://evil.test/api/auth/magic-link/verify?token=SECRET',
      }),
    ).rejects.toThrow(/EMAIL_TOKEN_HREF_INVALID/)
    await magic?.options?.sendMagicLink?.({
      email: 'a@b.c',
      url: 'https://app.example.com/api/auth/magic-link/verify?token=ok',
    })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('pins Better Auth limiter off: the kit D1 throttle is the only one', () => {
    // Unset, Better Auth enables a per-isolate memory limiter when NODE_ENV is 'production'.
    expect(factory().options.rateLimit?.enabled).toBe(false)
  })

  it('refuses a baseURL path other than / or the kit mount, which the throttle would not match', async () => {
    for (const baseURL of ['http://localhost:8787/auth', 'http://localhost:8787/api/auth/v2']) {
      expect(() => factory({ baseURL }), baseURL).toThrow('BETTER_AUTH_URL path')
    }
    for (const baseURL of ['http://localhost:8787/', 'http://localhost:8787/api/auth/']) {
      const res = await factory({ baseURL }).handler(
        new Request('http://localhost:8787/api/auth/ok'),
      )
      expect(res.status, baseURL).toBe(200)
    }
  })
})

describe('createBetterAuth construction', () => {
  // The provider composition runs inside the Better Auth build: it counts constructions.
  function counted() {
    const compose = vi.fn<OidcProviderConfig['compose']>(() => ({ plugins: [] }))
    return { compose, oidcProvider: { waitUntil: vi.fn(), compose } }
  }

  it('reads the session cookie issuer without building Better Auth, then builds it once', () => {
    const { compose, oidcProvider } = counted()
    const auth = factory({ oidcProvider, cookieName: 'kit_session', useSecureCookies: true })
    expect(requestSessionCookie(auth, 'kit=1')).toEqual({
      header: 'kit=1',
      name: '__Host-kit_session',
      secret: SECRET,
    })
    expect(compose).not.toHaveBeenCalled()
    expect(auth.api.getSession).toBe(auth.api.getSession)
    expect(auth.options.plugins?.map((p) => p.id)).toContain('organization')
    expect(compose).toHaveBeenCalledTimes(1)
  })

  it('builds each handle from its own options and database, in any order', () => {
    const first = counted()
    const second = counted()
    const [databaseA, databaseB] = [stubD1(), stubD1()]
    const a = factory({ database: databaseA, oidcProvider: first.oidcProvider, cookieName: 'a' })
    const b = factory({
      database: databaseB,
      oidcProvider: second.oidcProvider,
      cookieName: 'b',
      secret: `${SECRET}b`,
      useSecureCookies: false,
    })
    expect(b.options.advanced?.cookies?.session_token).toMatchObject({ name: 'b' })
    expect(a.options.advanced?.cookies?.session_token).toMatchObject({ name: '__Host-a' })
    expect(first.compose).toHaveBeenCalledWith(expect.any(Function), databaseA)
    expect(second.compose).toHaveBeenCalledWith(expect.any(Function), databaseB)
    expect(a.api).not.toBe(b.api)
    expect(requestSessionCookie(a, null)).toMatchObject({ name: '__Host-a', secret: SECRET })
    expect(requestSessionCookie(b, null)).toMatchObject({ name: 'b', secret: `${SECRET}b` })
  })

  it('builds each handle from its options as they were at its call', () => {
    const first = counted()
    const second = counted()
    const [databaseA, databaseB] = [stubD1(), stubD1()]
    const options = {
      database: databaseA,
      secret: SECRET,
      baseURL: 'http://localhost:8787',
      trustedOrigins: ['http://localhost:5173'],
      allowLoopbackOrigins: true,
      oidcProvider: first.oidcProvider,
      disablePasswordAuth: true,
    }
    const a = createBetterAuth(options) as BaAuth
    Object.assign(options, {
      database: databaseB,
      secret: `${SECRET}b`,
      baseURL: 'http://localhost:8788',
      oidcProvider: second.oidcProvider,
      disablePasswordAuth: false,
    })
    first.oidcProvider.compose = second.compose
    const b = createBetterAuth(options) as BaAuth
    expect(a.options.emailAndPassword?.enabled).toBe(false)
    expect(b.options.emailAndPassword?.enabled).toBe(true)
    expect([a.options.secret, a.options.baseURL]).toEqual([SECRET, 'http://localhost:8787'])
    expect([b.options.secret, b.options.baseURL]).toEqual([`${SECRET}b`, 'http://localhost:8788'])
    expect(first.compose).toHaveBeenCalledExactlyOnceWith(expect.any(Function), databaseA)
    expect(second.compose).toHaveBeenCalledExactlyOnceWith(expect.any(Function), databaseB)
    expect(requestSessionCookie(a, null).secret).toBe(SECRET)
  })

  it('reads options through getters and calls the provider on its own receiver', () => {
    class Provider implements OidcProviderConfig {
      readonly #plugins: ReturnType<OidcProviderConfig['compose']>['plugins'] = []
      composed = 0
      waitUntil = vi.fn()
      compose() {
        this.composed += 1
        return { plugins: this.#plugins }
      }
    }
    const provider = new Provider()
    const inherited = Object.create({
      get secret() {
        return SECRET
      },
    })
    const options = Object.assign(inherited, {
      database: stubD1(),
      baseURL: 'http://localhost:8787',
      trustedOrigins: ['http://localhost:5173'],
      allowLoopbackOrigins: true,
      oidcProvider: provider,
    })
    const auth = createBetterAuth(options) as BaAuth
    expect(auth.options.secret).toBe(SECRET)
    expect(provider.composed).toBe(1)
  })

  it('reads and joins the tables of the schema map as it was at the call', async () => {
    const { sqlite, reads } = sqliteFixture(
      'CREATE TABLE users_a (id TEXT PRIMARY KEY, disabled INTEGER NOT NULL, credential_generation INTEGER NOT NULL)',
      'CREATE TABLE sessions_a (id TEXT PRIMARY KEY, token TEXT NOT NULL, user_id TEXT NOT NULL, credential_generation INTEGER NOT NULL)',
    )
    const insertUser = sqlite.prepare('INSERT INTO users_a VALUES (?, 0, ?)')
    insertUser.run('user-other', 9)
    insertUser.run('user-a', 4)
    const insertSession = sqlite.prepare('INSERT INTO sessions_a VALUES (?, ?, ?, ?)')
    insertSession.run('session-other', 'token-other', 'user-other', 9)
    insertSession.run('session-a', 'token-a', 'user-a', 4)
    const session = sqliteTable('sessions_a', {
      id: text('id').primaryKey(),
      token: text('token').notNull(),
      userId: text('user_id').notNull(),
      credentialGeneration: integer('credential_generation').notNull(),
    }) as unknown as typeof betterAuthDrizzleSchema.session
    const schema = { ...betterAuthDrizzleSchema, user: userTable('users_a'), session }
    const auth = factory({ database: reads.db, schema })
    // users_b does not exist: a read through the reassigned table fails with "no such table".
    schema.user = userTable('users_b')
    await expect(
      auth.options.databaseHooks.session.create.before({ userId: 'user-a' }),
    ).resolves.toEqual({ data: { credentialGeneration: 4 } })
    expect(reads.count).toBe(1)
    // Better Auth joins the session to its user through the Drizzle relations.
    type Adapter = { findOne: (query: object) => Promise<unknown> }
    const adapter = (
      auth.options as unknown as { database: (options: unknown) => Adapter }
    ).database(auth.options)
    const where = [{ field: 'token', value: 'token-a' }]
    const joined = await adapter.findOne({ model: 'session', where, join: { user: true } })
    expect(joined).toMatchObject({ id: 'session-a', userId: 'user-a', user: { id: 'user-a' } })
    // One more statement: the user row comes from the join, not from a second lookup.
    expect(reads.count).toBe(2)
  })

  it('rejects configuration when called, before any use', () => {
    const { compose, oidcProvider } = counted()
    expect(() => factory({ oidcProvider, baseURL: 'not a url' })).toThrow('BETTER_AUTH_URL')
    expect(() =>
      factory({ oidcProvider, google: { clientId: '', clientSecret: '', allowedDomains: [] } }),
    ).toThrow('Invalid Google sign-in configuration')
    expect(() => factory({ oidcProvider, googleErrorURL: 'https://evil.test/login' })).toThrow(
      'googleErrorURL',
    )
    expect(compose).not.toHaveBeenCalled()
  })
})
