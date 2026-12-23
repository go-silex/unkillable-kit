/** Sign-in and recovery through verified login addresses on the real Kit mount (ADR-0031 D7, D8). */
import { AppError } from '@kit/core'
import { createSqliteD1 } from '@kit/db/testing'
import { createEmailPort, type EmailPort, type SendEmailBinding } from '@kit/email'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC } from '../auth-email'
import { createBetterAuth } from '../better-auth-factory'
import { type BetterAuthHandlerEnv, createBetterAuthHandler } from '../policy/better-auth-handler'
import { BA_THROTTLE_LIMIT } from '../repos/ba-throttle'
import { awaiting, loginAddressMount, proofToken } from '../test/login-address-mount'
import {
  insertSecondary,
  loginAddressRows,
  storeWithLoginAddresses,
  storeWithoutLoginAddresses,
} from '../test/login-address-stores'
import { LOGIN_ADDRESS_PROOF_LIMIT } from './plugin'
import { noRecoveryInFlight } from './recovery'
import { recordLoginAddressRequest } from './requests'

const origin = 'https://auth.example.test'
const password = 'p'.repeat(16)
const primary = 'ada@example.test'
const secondary = 'ada.work@example.test'
const tokenLifetime = RESET_PASSWORD_TOKEN_EXPIRES_IN_SEC * 1000

type Sent = Parameters<EmailPort['send']>[0]
type MountOptions = {
  /** The `loginAddresses` opt-in; on unless `false`. */
  loginAddresses?: boolean
  allowPublicSignup?: boolean
  disablePasswordAuth?: boolean
  /** The App's port under the recording layer; defaults to an accepting port. */
  emailPort?: EmailPort
  /** Runs while a mail is rendered: after Better Auth's lookup, before the handoff to the port. */
  onRender?: () => void | Promise<void>
  /** Runs as each D1 statement is prepared, before it executes. */
  onPrepare?: (query: string) => void
  /** Completes before each single D1 statement executes; batches run without it. */
  beforeExecute?: (query: string) => Promise<void>
}

// One distinct client address per request keeps the address budget out of the way; e-mail
// budgets still apply.
let clients = 0
function nextClient() {
  clients += 1
  return `10.0.${Math.floor(clients / 250) % 250}.${(clients % 250) + 1}`
}

function mount(sqlite: Database.Database, options: MountOptions = {}) {
  const sqliteD1 = createSqliteD1(sqlite)
  const d1: typeof sqliteD1 = {
    ...sqliteD1,
    prepare: (query) => {
      options.onPrepare?.(query)
      const statement = sqliteD1.prepare(query)
      return options.beforeExecute ? awaiting(statement, query, options.beforeExecute) : statement
    },
  }
  const db = drizzle(d1 as Parameters<typeof drizzle>[0])
  const sent: Sent[] = []
  const inner = options.emailPort ?? { send: async () => ({ ok: true, transport: 'log' }) }
  const auth = createBetterAuth({
    database: d1,
    secret: 'x'.repeat(40),
    baseURL: origin,
    trustedOrigins: [origin],
    useSecureCookies: false,
    allowPublicSignup: options.allowPublicSignup ?? false,
    disablePasswordAuth: options.disablePasswordAuth,
    emailPort: {
      async send(message) {
        sent.push(message)
        return inner.send(message)
      },
    },
    emailConfig: {
      productName: 'Kit',
      fallbackLocale: 'en',
      resolveRecipientLocale: async () => {
        await options.onRender?.()
      },
    },
    ...(options.loginAddresses === false ? {} : { loginAddresses: { enabled: true } }),
  })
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

  const call = (path: string, init: { method?: string; body?: object; cookie?: string } = {}) =>
    app.request(`${origin}/api/auth${path}`, {
      method: init.method ?? 'GET',
      headers: {
        origin,
        'cf-connecting-ip': nextClient(),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    })
  const post = (path: string, body: object) => call(path, { method: 'POST', body })

  async function sessionUser(response: Response): Promise<string | null> {
    const cookie = cookieOf(response)
    if (!cookie) return null
    const session = await (await call('/get-session', { cookie })).json()
    return session?.user?.id ?? null
  }

  async function signIn(email: string, secret = password) {
    const response = await post('/sign-in/email', { email, password: secret })
    const body = await response.json()
    return {
      status: response.status,
      userId: body.user?.id ?? null,
      error: body.error,
      cookie: cookieOf(response),
    }
  }

  async function signUp(email: string) {
    const response = await post('/sign-up/email', { email, password, name: 'Synthetic' })
    return { status: response.status, body: await response.json(), cookie: cookieOf(response) }
  }

  /** The holder's own promotion of `email` to primary (ADR-0031 D5), as their browser sends it. */
  async function promote(cookie: string, email: string) {
    const response = await call('/login-addresses/promote', {
      method: 'POST',
      body: { email },
      cookie,
    })
    return { status: response.status, body: await response.json() }
  }

  /** Requests a link, follows the one mailed, and returns who it signed in and where it went. */
  async function magicLink(email: string) {
    const before = sent.length
    const request = await post('/sign-in/magic-link', {
      email,
      callbackURL: '/home',
      newUserCallbackURL: '/welcome',
      errorCallbackURL: '/error',
    })
    const mail = sent.slice(before)
    const href = mail[0] ? /https:\/\/\S+/.exec(mail[0].text)?.[0] : undefined
    if (!href) return { status: request.status, mail, verify: null, userId: null, location: null }
    const link = new URL(href)
    const verify = await call(`${link.pathname.replace(/^\/api\/auth/, '')}${link.search}`)
    return {
      status: request.status,
      mail,
      verify: verify.status,
      userId: await sessionUser(verify),
      location: verify.headers.get('location'),
    }
  }

  async function reset(email: string) {
    const before = sent.length
    const response = await post('/request-password-reset', { email, redirectTo: '/reset-password' })
    return { status: response.status, mail: sent.slice(before) }
  }

  return { post, signIn, signUp, magicLink, reset, promote, sent }
}

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ')
}

/** Recipient and purpose of each send; `ordinary` when the send carries no `purpose` key at all. */
function deliveries(mail: Sent[]) {
  return mail.map((message) => [message.to, 'purpose' in message ? message.purpose : 'ordinary'])
}

function resetToken(message: Sent): string {
  const href = /https:\/\/\S+/.exec(message.text)?.[0]
  const token = href ? new URL(href).searchParams.get('token') : null
  if (!token) throw new Error('reset mail without a token link')
  return token
}

/**
 * A User created through the Kit's own sign-up, then marked verified as a completed proof would,
 * with the session cookie of that sign-up.
 */
async function seedUser(sqlite: Database.Database, email: string, verified = true) {
  const { signUp } = mount(sqlite, { allowPublicSignup: true, loginAddresses: false })
  const { status, body, cookie } = await signUp(email)
  if (status !== 200) throw new Error(`seed sign-up failed: ${status}`)
  if (verified)
    sqlite.prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?').run(body.user.id)
  return { id: body.user.id as string, cookie }
}

/** Ada with a verified secondary, and her browser session. */
async function twoAddressStore() {
  const sqlite = storeWithLoginAddresses()
  const { id: ada, cookie } = await seedUser(sqlite, primary)
  insertSecondary(sqlite, ada, secondary)
  return { sqlite, ada, cookie }
}

/** A pending request recorded by the Kit's own writer (ADR-0031 D3 rule 3); it holds nothing. */
async function recordPendingRequest(sqlite: Database.Database, userId: string, address: string) {
  const db = drizzle(createSqliteD1(sqlite) as Parameters<typeof drizzle>[0])
  const recorded = await recordLoginAddressRequest(db, {
    userId,
    address,
    kind: 'secondary',
    proof: `proof-${userId}`,
    expiresAt: Date.now() + 3_600_000,
  })
  if (!recorded) throw new Error('pending request not recorded')
}

const dialect = new SQLiteSyncDialect()

/** Whether the promotion guard would let a primary change of `userId` commit now (ADR-0031 D7). */
function recoveryIdle(sqlite: Database.Database, userId: string): boolean {
  const guard = dialect.sqlToQuery(noRecoveryInFlight(userId, Date.now()))
  return (
    sqlite
      .prepare(`SELECT ${guard.sql}`)
      .pluck()
      .get(...guard.params) === 1
  )
}

const promoted = { status: 200, body: { address: secondary, kind: 'primary', verified: true } }
const recoveryInProgress = { status: 409, body: { code: 'RECOVERY_IN_PROGRESS' } }

function reservations(sqlite: Database.Database) {
  return sqlite
    .prepare("SELECT count(*) FROM verification WHERE identifier LIKE 'login-address-recovery:%'")
    .pluck()
    .get()
}

/** The reservation statement of a reset: the one write that reads the login address set. */
function isReservation(query: string) {
  return query.startsWith('insert into "verification"') && query.includes('"login_address"')
}

/** Better Auth's write of a reset token, after it set the token's expiry. */
function isTokenWrite(query: string) {
  return query.startsWith('insert into "verification"') && !query.includes('"login_address"')
}

/** A port that keeps each send until the test lets it return, as a slow or stalled transport would. */
function heldPort() {
  const held: (() => void)[] = []
  const arrivals: (() => void)[] = []
  const port: EmailPort = {
    async send() {
      await new Promise<void>((resolve) => {
        held.push(resolve)
        for (const arrived of arrivals.splice(0)) arrived()
      })
      return { ok: true, transport: 'log' }
    },
  }
  /** Resolves once `count` sends wait at the port. */
  async function waiting(count: number) {
    while (held.length < count) await new Promise<void>((resolve) => arrivals.push(resolve))
  }
  return { port, held, waiting }
}

function userRows(sqlite: Database.Database) {
  return sqlite.prepare('SELECT id, email, email_verified FROM "user" ORDER BY id').all()
}

describe('verified login addresses on the Kit mount', () => {
  it('signs in the same User through either address, by password and by magic link', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const { id: bob } = await seedUser(sqlite, 'bob@example.test')
    insertSecondary(sqlite, bob, 'bob.home@example.test')
    const users = userRows(sqlite)
    const addresses = loginAddressRows(sqlite)
    const kit = mount(sqlite)

    for (const email of [primary, secondary, 'ADA.Work@Example.test']) {
      expect(await kit.signIn(email), email).toMatchObject({ status: 200, userId: ada })
    }
    const throughPrimary = await kit.magicLink(primary)
    const throughSecondary = await kit.magicLink(secondary)
    expect([throughPrimary.userId, throughSecondary.userId]).toEqual([ada, ada])
    expect(throughSecondary.location).toBe(`${origin}/home`)
    expect(deliveries([...throughPrimary.mail, ...throughSecondary.mail])).toEqual([
      [primary, 'ordinary'],
      [secondary, 'ordinary'],
    ])
    // Another User's address reaches that User only, never the requester.
    expect(await kit.signIn('bob.home@example.test')).toMatchObject({ status: 200, userId: bob })
    // Signing in changed no primary, flag or address.
    expect(userRows(sqlite)).toEqual(users)
    expect(loginAddressRows(sqlite)).toEqual(addresses)
  })

  it('never creates a User for a held address, whatever the sign-up setting', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const open = mount(sqlite, { allowPublicSignup: true })
    const takenPrimary = await open.signUp(primary)
    const takenSecondary = await open.signUp(secondary)
    expect(takenSecondary).toEqual(takenPrimary)
    expect(takenSecondary.status).toBe(400)
    expect(await open.magicLink(secondary)).toMatchObject({
      userId: ada,
      location: `${origin}/home`,
    })
    const stranger = await open.magicLink('new@example.test')
    expect(stranger.location).toBe(`${origin}/welcome`)
    expect(stranger.userId).not.toBe(ada)

    const closed = mount(sqlite)
    const closedPrimary = await closed.signUp(primary)
    expect(await closed.signUp(secondary)).toEqual(closedPrimary)
    expect(closedPrimary.status).toBe(403)
    expect(await closed.magicLink(secondary)).toMatchObject({ userId: ada })
    const unknown = await closed.magicLink('unknown@example.test')
    expect(unknown.userId).toBeNull()
    expect(unknown.location).toContain('error=new_user_signup_disabled')
    expect(sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(2)
  })

  it('refuses a disabled User through every address', async () => {
    const { sqlite, ada } = await twoAddressStore()
    sqlite.prepare('UPDATE "user" SET disabled = 1 WHERE id = ?').run(ada)
    const kit = mount(sqlite)

    const byPrimary = await kit.signIn(primary)
    expect(byPrimary.status).toBe(401)
    expect(await kit.signIn(secondary)).toEqual(byPrimary)
    const linkPrimary = await kit.magicLink(primary)
    const linkSecondary = await kit.magicLink(secondary)
    expect([linkPrimary.userId, linkSecondary.userId]).toEqual([null, null])
    expect(linkSecondary.verify).toBe(linkPrimary.verify)
  })

  it('keeps magic links through either address when password mode is off', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const kit = mount(sqlite, { disablePasswordAuth: true })

    expect((await kit.signIn(secondary)).status).toBe(404)
    expect(await kit.reset(secondary)).toEqual({ status: 404, mail: [] })
    expect((await kit.magicLink(secondary)).userId).toBe(ada)
    expect((await kit.magicLink(primary)).userId).toBe(ada)
  })

  it('sends a reset through either address only to the current verified primary', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const kit = mount(sqlite)

    const throughPrimary = await kit.reset(primary)
    const throughSecondary = await kit.reset(secondary)
    expect([throughPrimary.status, throughSecondary.status]).toEqual([200, 200])
    expect(deliveries([...throughPrimary.mail, ...throughSecondary.mail])).toEqual([
      [primary, 'recovery'],
      [primary, 'recovery'],
    ])
    const changed = await kit.post('/reset-password', {
      newPassword: 'n'.repeat(16),
      token: resetToken(throughSecondary.mail[0]!),
    })
    expect(changed.status).toBe(200)
    const signedIn = await kit.signIn(secondary, 'n'.repeat(16))
    expect(signedIn).toMatchObject({ status: 200, userId: ada })

    expect(await kit.promote(signedIn.cookie, secondary)).toEqual(promoted)
    const afterPrimary = await kit.reset(primary)
    const afterSecondary = await kit.reset(secondary)
    expect(deliveries([...afterPrimary.mail, ...afterSecondary.mail])).toEqual([
      [secondary, 'recovery'],
      [secondary, 'recovery'],
    ])
    expect(await kit.signIn(primary, 'n'.repeat(16))).toMatchObject({ userId: ada })
    expect((await kit.magicLink(primary)).userId).toBe(ada)
    expect((await kit.magicLink(secondary)).userId).toBe(ada)
  })

  it('cancels a reset whose recipient stops being the primary before the handoff', async () => {
    const { sqlite, cookie } = await twoAddressStore()
    const promotions: unknown[] = []
    const kit = mount(sqlite, {
      onRender: async () => {
        if (promotions.length === 0) promotions.push(await kit.promote(cookie, secondary))
      },
    })

    // Better Auth looked Ada up while `primary` was hers; she promoted another before the handoff.
    expect(await kit.reset(primary)).toEqual({ status: 200, mail: [] })
    expect(promotions).toEqual([promoted])
    expect(deliveries((await kit.reset(primary)).mail)).toEqual([[secondary, 'recovery']])
  })

  it('cancels a reset whose recipient stops being the primary during its budget charge', async () => {
    const { sqlite, cookie } = await twoAddressStore()
    let armed = false
    const promotions: unknown[] = []
    const kit = mount(sqlite, {
      onRender: () => {
        armed = promotions.length === 0
      },
      // After rendering, the next bucket write is the recovery charge toward the primary.
      beforeExecute: async (query) => {
        if (!(armed && query.includes('rate_limit_buckets'))) return
        armed = false
        promotions.push(await kit.promote(cookie, secondary))
      },
    })

    expect(await kit.reset(secondary)).toEqual({ status: 200, mail: [] })
    expect(promotions).toEqual([promoted])
    expect(deliveries((await kit.reset(primary)).mail)).toEqual([[secondary, 'recovery']])
  })

  it('holds a primary change while the port has a reset, then lets it commit', async () => {
    const { sqlite, cookie } = await twoAddressStore()
    const transport = heldPort()
    const kit = mount(sqlite, { emailPort: transport.port })

    const pending = kit.reset(secondary)
    await transport.waiting(1)
    const users = userRows(sqlite)
    const addresses = loginAddressRows(sqlite)
    expect(await kit.promote(cookie, secondary)).toMatchObject(recoveryInProgress)
    // Refused without effect: the primary the reset was handed to is still the primary.
    expect(userRows(sqlite)).toEqual(users)
    expect(loginAddressRows(sqlite)).toEqual(addresses)
    transport.held[0]!()
    expect((await pending).status).toBe(200)
    // Handed over while `primary` was still the primary; the change commits once the port returned.
    expect(reservations(sqlite)).toBe(0)
    expect(await kit.promote(cookie, secondary)).toEqual(promoted)
    const after = kit.reset(primary)
    await transport.waiting(2)
    transport.held[1]!()
    await after
    expect(deliveries(kit.sent)).toEqual([
      [primary, 'recovery'],
      [secondary, 'recovery'],
    ])
  })

  it('releases the reservation when the port fails', async () => {
    const { sqlite, cookie } = await twoAddressStore()
    const kit = mount(sqlite, {
      emailPort: {
        send: async () => {
          throw new Error('transport unavailable')
        },
      },
    })

    expect((await kit.reset(secondary)).status).toBe(200)
    expect(reservations(sqlite)).toBe(0)
    expect(await kit.promote(cookie, secondary)).toEqual(promoted)
  })

  it("sends nothing when the handoff comes after the reset token's stored expiry", async () => {
    const { sqlite, cookie } = await twoAddressStore()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    try {
      let stalls = 2
      const kit = mount(sqlite, {
        // The token write and the reservation each take half a token lifetime: the sender starts
        // before the token expires, the handoff comes after.
        onPrepare: (query) => {
          if (stalls < 1 || !(isTokenWrite(query) || isReservation(query))) return
          stalls -= 1
          vi.setSystemTime(Date.now() + tokenLifetime / 2)
        },
      })

      expect(await kit.reset(primary)).toEqual({ status: 200, mail: [] })
      expect(reservations(sqlite)).toBe(0)
      expect(await kit.promote(cookie, secondary)).toEqual(promoted)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reserves nothing when the reset token expired while Better Auth stored it', async () => {
    const { sqlite, ada, cookie } = await twoAddressStore()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    try {
      let stalls = 1
      let held = false
      const kit = mount(sqlite, {
        onPrepare: (query) => {
          // From the token write on, a guarded primary change could commit before each statement.
          if (stalls < 1 && !recoveryIdle(sqlite, ada)) held = true
          // Better Auth set the token's expiry, then its write took a whole token lifetime.
          if (stalls < 1 || !isTokenWrite(query)) return
          stalls -= 1
          vi.setSystemTime(Date.now() + tokenLifetime)
        },
      })

      expect(await kit.reset(primary)).toEqual({ status: 200, mail: [] })
      expect(held).toBe(false)
      expect(reservations(sqlite)).toBe(0)
      expect(await kit.promote(cookie, secondary)).toEqual(promoted)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a newer reservation when an interrupted reset releases late', async () => {
    const { sqlite, ada, cookie } = await twoAddressStore()
    const transport = heldPort()
    const kit = mount(sqlite, { emailPort: transport.port })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    try {
      const interrupted = kit.reset(primary)
      await transport.waiting(1)
      expect(recoveryIdle(sqlite, ada)).toBe(false)
      // The first Worker stays at the port until its reservation lapses, a token lifetime after
      // its token.
      vi.setSystemTime(Date.now() + 2 * tokenLifetime)
      expect(recoveryIdle(sqlite, ada)).toBe(true)

      const next = kit.reset(secondary)
      await transport.waiting(2)
      transport.held[0]!()
      await interrupted
      // Its late release removed its own reservation only: the newer one still holds the primary.
      expect(reservations(sqlite)).toBe(1)
      expect(await kit.promote(cookie, secondary)).toMatchObject(recoveryInProgress)
      // The mail it handed over before lapsing carries an expired link.
      const stale = await kit.post('/reset-password', {
        newPassword: 'n'.repeat(16),
        token: resetToken(kit.sent[0]!),
      })
      expect(stale.status).toBe(400)

      transport.held[1]!()
      await next
      expect(deliveries(kit.sent)).toEqual([
        [primary, 'recovery'],
        [primary, 'recovery'],
      ])
      expect(await kit.promote(cookie, secondary)).toEqual(promoted)
    } finally {
      vi.useRealTimers()
    }
  })

  it('spends one e-mail budget on proof and recovery mail to an address', async () => {
    const sqlite = storeWithLoginAddresses()
    const kit = loginAddressMount(sqlite)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    try {
      const ada = await kit.holder(primary)
      for (let n = 0; n < LOGIN_ADDRESS_PROOF_LIMIT; n += 1)
        expect((await kit.requestAddress(ada.cookie, secondary)).status).toBe(200)
      expect((await kit.prove(ada.cookie, proofToken(kit.sent.at(-1)))).status).toBe(200)
      expect(await kit.promote(ada.cookie, secondary)).toMatchObject(promoted)
      const reset = () =>
        kit.call('POST', '/request-password-reset', {
          body: { email: primary, redirectTo: '/reset-password' },
        })
      for (let n = LOGIN_ADDRESS_PROOF_LIMIT; n < BA_THROTTLE_LIMIT; n += 1) await reset()
      // The address's one budget is spent by both kinds of mail: one more reset sends nothing.
      expect((await reset()).status).toBe(200)
      expect(kit.sent.map((mail) => [mail.to, mail.purpose])).toEqual([
        ...Array(LOGIN_ADDRESS_PROOF_LIMIT).fill([secondary, 'address-proof']),
        ...Array(BA_THROTTLE_LIMIT - LOGIN_ADDRESS_PROOF_LIMIT).fill([secondary, 'recovery']),
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves a primary stored in another spelling to its User', async () => {
    const { sqlite, ada } = await twoAddressStore()
    sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run('Ada@Example.test', ada)
    const kit = mount(sqlite)

    expect(await kit.signIn(primary)).toMatchObject({ status: 200, userId: ada })
    expect((await kit.magicLink(primary)).userId).toBe(ada)
    expect(
      deliveries([...(await kit.reset(primary)).mail, ...(await kit.reset(secondary)).mail]),
    ).toEqual([
      ['Ada@Example.test', 'recovery'],
      ['Ada@Example.test', 'recovery'],
    ])
    const open = mount(sqlite, { allowPublicSignup: true })
    expect((await open.signUp(primary)).status).toBe(400)
    expect(sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(1)
  })

  it('shares one e-mail budget toward the primary across addresses', async () => {
    const { sqlite } = await twoAddressStore()
    const kit = mount(sqlite)
    const throughSecondary = 12
    // Every request falls in one fixed throttle window.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 0, 1))
    try {
      for (let n = 0; n < throughSecondary; n += 1) await kit.reset(secondary)
      for (let n = throughSecondary; n < BA_THROTTLE_LIMIT; n += 1) await kit.reset(primary)
      expect(kit.sent).toHaveLength(BA_THROTTLE_LIMIT)
      // The primary's budget is spent: naming it is throttled, and another address sends nothing.
      expect(await kit.reset(primary)).toEqual({ status: 429, mail: [] })
      expect(await kit.reset(secondary)).toEqual({ status: 200, mail: [] })
      expect(deliveries(kit.sent).every(([to]) => to === primary)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps magic links and a reset to an unverified primary ordinary', async () => {
    const sqlite = storeWithLoginAddresses()
    await seedUser(sqlite, 'carol@example.test', false)
    await seedUser(sqlite, 'dan@example.test')
    const kit = mount(sqlite)

    const unverified = await kit.reset('carol@example.test')
    const verified = await kit.reset('dan@example.test')
    const link = await kit.magicLink('dan@example.test')
    expect(deliveries([...unverified.mail, ...verified.mail, ...link.mail])).toEqual([
      ['carol@example.test', 'ordinary'],
      ['dan@example.test', 'recovery'],
      ['dan@example.test', 'ordinary'],
    ])
  })

  it('treats a pending request as unknown and never lets it hide the holder', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const { id: bob } = await seedUser(sqlite, 'bob@example.test')
    await recordPendingRequest(sqlite, ada, 'ada.next@example.test')
    await recordPendingRequest(sqlite, bob, primary)
    const kit = mount(sqlite)

    expect(await kit.signIn(primary)).toMatchObject({ status: 200, userId: ada })
    expect((await kit.magicLink(primary)).userId).toBe(ada)
    expect(deliveries((await kit.reset(primary)).mail)).toEqual([[primary, 'recovery']])

    expect((await kit.signIn('ada.next@example.test')).status).toBe(401)
    expect(await kit.reset('ada.next@example.test')).toEqual({ status: 200, mail: [] })
    const pending = await kit.magicLink('ada.next@example.test')
    expect(pending.location).toContain('error=new_user_signup_disabled')
    expect(sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(2)
  })

  it('keeps the unverified-primary checks of a single-address mount', async () => {
    async function journey(loginAddresses: boolean) {
      const sqlite = storeWithLoginAddresses()
      const { id: carol } = await seedUser(sqlite, 'carol@example.test', false)
      const kit = mount(sqlite, { loginAddresses })
      const before = await kit.signIn('carol@example.test')
      const link = await kit.magicLink('carol@example.test')
      // Better Auth's magic link to an unverified User removes its password credential.
      const after = await kit.signIn('carol@example.test')
      return {
        statuses: [before.status, link.verify, after.status],
        signedIn: [before.userId, link.userId].map((id) => id === carol),
        rows: userRows(sqlite).map((row) => ({ ...(row as object), id: undefined })),
      }
    }
    expect(await journey(true)).toEqual(await journey(false))
  })

  it('refuses rather than creating a User when the address store cannot be read', async () => {
    const sqlite = storeWithoutLoginAddresses()
    const { id: ada } = await seedUser(sqlite, primary)
    const kit = mount(sqlite, { allowPublicSignup: true })

    expect((await kit.signUp('new@example.test')).status).toBe(500)
    expect((await kit.magicLink('new@example.test')).verify).toBe(500)
    expect(sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(1)
    // A primary is found before the set is read; its reset is checked against the set, unsent.
    expect(await kit.signIn(primary)).toMatchObject({ status: 200, userId: ada })
    expect(await kit.reset(primary)).toEqual({ status: 200, mail: [] })
  })

  it('leaves a single-address mount unchanged without the opt-in', async () => {
    const { sqlite, ada } = await twoAddressStore()
    const kit = mount(sqlite, { loginAddresses: false })

    expect(await kit.signIn(primary)).toMatchObject({ status: 200, userId: ada })
    expect((await kit.signIn(secondary)).status).toBe(401)
    expect((await kit.magicLink(secondary)).location).toContain('error=new_user_signup_disabled')
    expect(await kit.reset(secondary)).toEqual({ status: 200, mail: [] })
    expect(deliveries((await kit.reset(primary)).mail)).toEqual([[primary, 'ordinary']])
  })

  it('keeps every transport restriction on recovery mail', async () => {
    const sqlite = storeWithLoginAddresses()
    const { id: ada } = await seedUser(sqlite, primary)
    insertSecondary(sqlite, ada, 'ada@elsewhere.example')
    const { id: bob } = await seedUser(sqlite, 'bob@elsewhere.example')
    insertSecondary(sqlite, bob, 'bob@example.test')
    const transported: Parameters<SendEmailBinding['send']>[0][] = []
    const kit = mount(sqlite, {
      emailPort: createEmailPort({
        transport: 'cf',
        environment: 'staging',
        email: {
          async send(message) {
            transported.push(message)
            return { messageId: 'synthetic' }
          },
        },
        from: 'auth@example.com',
        allowDomains: ['example.test'],
      }),
    })

    // Allowed primary: sent with the staging From pin and subject prefix.
    await kit.reset('ada@elsewhere.example')
    // Refused primary: nothing is sent, and the reset never falls back to the address named.
    expect(await kit.reset('bob@example.test')).toMatchObject({ status: 200 })
    await kit.magicLink('bob@example.test')
    expect(deliveries(kit.sent)).toEqual([
      [primary, 'recovery'],
      ['bob@elsewhere.example', 'recovery'],
      ['bob@example.test', 'ordinary'],
    ])
    expect(transported.map(({ to, from }) => [to, from])).toEqual([
      [primary, 'auth@example.com'],
      ['bob@example.test', 'auth@example.com'],
    ])
    expect(transported.every(({ subject }) => subject.startsWith('[TEST STAGING] '))).toBe(true)
  })
})
