/** The real Kit mount with the `loginAddresses` opt-in of `createBetterAuth`, on a synthetic store. */
import { AppError } from '@kit/core'
import type { KitD1Statement } from '@kit/db'
import { createSqliteD1 } from '@kit/db/testing'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { Hono } from 'hono'
import { vi } from 'vitest'
import * as z from 'zod'
import type { AuthEmailPort } from '../auth-email'
import { createBetterAuth, type KitBetterAuth } from '../better-auth-factory'
import type { GoogleSignInOptions } from '../google/sign-in'
import type { LoginAddressesOption } from '../login-addresses/composition'
import { GOOGLE_CLIENT, googleBoundary } from '../oidc/oidc-google.fixture'
import { type BetterAuthHandlerEnv, createBetterAuthHandler } from '../policy/better-auth-handler'
import type { KitRepoDb } from '../repos/db-type'

export const origin = 'https://auth.example.test'
const password = 'p'.repeat(16)
export const confirmPage = '/settings/addresses/confirm'
/** Synthetic Google sign-in for `example.test` addresses; no request leaves the test. */
export const google: GoogleSignInOptions = {
  clientId: GOOGLE_CLIENT,
  clientSecret: crypto.randomUUID(),
  allowedDomains: ['example.test'],
}

export type SentMail = Parameters<AuthEmailPort['send']>[0]
type Reply = { status: number; body: unknown; cookies: string[]; headers: Headers }
const signedUp = z.object({ user: z.object({ id: z.string() }) })
const sessionUser = z.object({ user: z.object({ id: z.string(), email: z.string() }) }).nullable()
type Call = { cookie?: string; body?: object; headers?: Record<string, string>; ip?: string }

/** `statement`, and each statement bound from it, awaiting `hook` before it executes. */
export function awaiting(
  statement: KitD1Statement,
  query: string,
  hook: (query: string) => Promise<void>,
): KitD1Statement {
  const { bind, first, run, all, raw } = statement
  // Batches find statements by identity, so the bound statement itself carries the hook.
  return Object.assign(statement, {
    bind: (...values: unknown[]) => awaiting(bind(...values), query, hook),
    first: async <T>() => {
      await hook(query)
      return first<T>()
    },
    run: async () => {
      await hook(query)
      return run()
    },
    all: async () => {
      await hook(query)
      return all()
    },
    raw: async <T>() => {
      await hook(query)
      return raw<T>()
    },
  })
}

/** The Kit auth routes of `auth` behind a minimal App, answering an `AppError` with its code. */
export function authApp(auth: KitBetterAuth, db: KitRepoDb) {
  const app = new Hono<BetterAuthHandlerEnv>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    c.set('betterAuth', auth)
    c.set('requestId', 'req_test')
    await next()
  })
  app.all('/api/auth/*', createBetterAuthHandler())
  app.onError((error) =>
    error instanceof AppError
      ? Response.json({ code: error.code }, { status: error.status })
      : Response.json({ code: 'UNEXPECTED' }, { status: 500 }),
  )
  return app
}

export function loginAddressMount(
  sqlite: Database.Database,
  {
    port,
    loginAddresses = { enabled: true },
    googleOptions,
    oidcSignIn,
    allowPublicSignup = true,
    beforeExecute,
  }: {
    port?: AuthEmailPort
    /** The opt-in as an App passes it; `null` mounts without it. */
    loginAddresses?: LoginAddressesOption | null
    oidcSignIn?: boolean
    allowPublicSignup?: boolean
    googleOptions?: GoogleSignInOptions
    /** Completes before each single D1 statement executes; batches run without it. */
    beforeExecute?: (query: string) => Promise<void>
  } = {},
) {
  const sqliteD1 = createSqliteD1(sqlite)
  const d1: typeof sqliteD1 = beforeExecute
    ? { ...sqliteD1, prepare: (query) => awaiting(sqliteD1.prepare(query), query, beforeExecute) }
    : sqliteD1
  const db: KitRepoDb = drizzle(d1 as Parameters<typeof drizzle>[0])
  const sent: SentMail[] = []
  const recording: AuthEmailPort = {
    async send(input) {
      sent.push(input)
      return { ok: true, transport: 'test' }
    },
  }
  const auth = createBetterAuth({
    database: d1,
    secret: 'x'.repeat(40),
    baseURL: origin,
    trustedOrigins: [origin],
    useSecureCookies: false,
    allowPublicSignup,
    emailPort: port ?? recording,
    emailConfig: {
      productName: 'Example',
      fallbackLocale: 'en',
      resolveRecipientLocale: () => undefined,
    },
    ...(loginAddresses ? { loginAddresses } : {}),
    ...(googleOptions ? { google: googleOptions } : {}),
    oidcSignIn,
  })
  const app = authApp(auth, db)
  // Each request gets its own platform address unless a test sets one: the address bucket is
  // exercised elsewhere and would otherwise end a long journey.
  let nextIp = 0
  const call = async (method: string, path: string, options: Call = {}): Promise<Reply> => {
    nextIp++
    const headers: Record<string, string> = {
      origin,
      'cf-connecting-ip': options.ip ?? `10.0.${nextIp >> 8}.${nextIp & 255}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...options.headers,
    }
    const response = await app.request(`${origin}/api/auth${path}`, {
      method,
      headers,
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    })
    const text = await response.text()
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      cookies: response.headers.getSetCookie(),
      headers: response.headers,
    }
  }

  /** The User a set of `Set-Cookie` headers signs in, or `null`. */
  const signedIn = async (setCookies: string[]) => {
    const cookie = cookieHeader(setCookies)
    if (!cookie) return null
    return sessionUser.parse((await call('GET', '/get-session', { cookie })).body)?.user ?? null
  }

  /** Signs up through the mount; `verified` then marks the primary as an App would after proof. */
  const holder = async (email: string, verified = true) => {
    const signUp = await call('POST', '/sign-up/email', {
      body: { email, password, name: 'Synthetic' },
    })
    if (signUp.status !== 200) throw new Error(`sign-up failed: ${signUp.status}`)
    const { id } = signedUp.parse(signUp.body).user
    if (verified) sqlite.prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?').run(id)
    return { id, cookie: cookieHeader(signUp.cookies) }
  }

  /** Password sign-in: the status and, on success, the User and its session cookie. */
  const passwordSignIn = async (email: string, secret = password) => {
    const reply = await call('POST', '/sign-in/email', { body: { email, password: secret } })
    const user = reply.status === 200 ? await signedIn(reply.cookies) : null
    return { status: reply.status, userId: user?.id ?? null, cookie: cookieHeader(reply.cookies) }
  }

  const signIn = async (email: string) => {
    const reply = await passwordSignIn(email)
    if (reply.status !== 200) throw new Error(`sign-in failed: ${reply.status}`)
    return reply.cookie
  }

  /** Requests a magic link, follows the one mailed, and returns the mail and who it signed in. */
  const magicLink = async (email: string) => {
    const before = sent.length
    await call('POST', '/sign-in/magic-link', {
      body: { email, callbackURL: '/home', errorCallbackURL: '/error' },
    })
    const mail = sent.slice(before)
    const href = mail[0] ? /https:\/\/\S+/.exec(mail[0].text)?.[0] : undefined
    if (!href) return { mail, userId: null }
    const link = new URL(href)
    const verify = await call('GET', `${link.pathname.replace(/^\/api\/auth/, '')}${link.search}`)
    return { mail, userId: (await signedIn(verify.cookies))?.id ?? null }
  }

  /** Requests a password reset and returns the mail it sent. */
  const reset = async (email: string) => {
    const before = sent.length
    const reply = await call('POST', '/request-password-reset', {
      body: { email, redirectTo: '/reset-password' },
    })
    return { status: reply.status, mail: sent.slice(before) }
  }

  /**
   * One Google redirect sign-in whose verified ID token carries `claims`: the error the callback
   * redirects with, and who it signed in. Google's token and key endpoints are synthetic.
   */
  const googleSignIn = async (claims: { sub: string; email: string }) => {
    googleBoundary(true, claims, crypto.randomUUID())
    try {
      const start = await call('POST', '/sign-in/social', {
        body: { provider: 'google', callbackURL: `${origin}/done` },
      })
      const { url } = z.object({ url: z.string() }).parse(start.body)
      const state = new URL(url).searchParams.get('state') ?? ''
      const query = new URLSearchParams({ code: 'google-authorization-code', state })
      const callback = await call('GET', `/callback/google?${query}`, {
        cookie: cookieHeader(start.cookies),
      })
      const location = new URL(callback.headers.get('location') ?? '', origin)
      const user = await signedIn(callback.cookies)
      return { error: location.searchParams.get('error'), userId: user?.id ?? null }
    } finally {
      vi.unstubAllGlobals()
    }
  }

  const requestAddress = (cookie: string, email: string, callbackURL = confirmPage) =>
    call('POST', '/login-addresses/request', { cookie, body: { email, callbackURL } })
  const prove = (cookie: string, token: string) =>
    call('POST', '/login-addresses/prove', { cookie, body: { token } })
  const promote = (cookie: string, email: string) =>
    call('POST', '/login-addresses/promote', { cookie, body: { email } })
  const list = (cookie: string) => call('GET', '/login-addresses', { cookie })

  return {
    auth,
    db,
    sent,
    call,
    holder,
    signIn,
    passwordSignIn,
    magicLink,
    reset,
    googleSignIn,
    requestAddress,
    prove,
    promote,
    list,
  }
}

function cookieHeader(setCookies: string[]): string {
  return setCookies
    .map((cookie) => cookie.split(';', 1)[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ')
}

/** The token of a proof link, read from the mail as its recipient would. */
export function proofToken(mail: SentMail | undefined): string {
  const match = mail?.text.match(/[?&]token=([A-Za-z0-9]+)/)
  if (!match) throw new Error('no proof link in mail')
  return match[1]!
}

/** Every row an address operation must leave alone, for before/after comparison. */
export function identitySnapshot(sqlite: Database.Database) {
  return {
    users: sqlite
      .prepare('SELECT id, email, name, disabled, credential_generation FROM "user" ORDER BY id')
      .all(),
    accounts: sqlite
      .prepare('SELECT id, user_id, provider_id, account_id, password FROM account ORDER BY id')
      .all(),
    sessions: sqlite
      .prepare('SELECT id, user_id, token, credential_generation FROM session ORDER BY id')
      .all(),
    members: sqlite.prepare('SELECT id, user_id, organization_id, role FROM member').all(),
  }
}
