/** @vitest-environment node */
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { betterAuth } from 'better-auth/minimal'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type CreateBetterAuthOpts, createBetterAuth } from '../better-auth-factory'
import { betterAuthDrizzleSchema as schema } from '../better-auth-schema'
import { disableAccount, enableAccount } from '../repos/account-state'
import type { KitRepoDb } from '../repos/db-type'
import { createMemoryD1Binding } from '../repos/memory-d1'
import { bindOidcSubject } from '../repos/oidc-bindings'
import type { OidcSignInResult } from './oidc-client'
import { createOidcProvider } from './oidc-provider'
import {
  checkOidcSession,
  endOidcSessions,
  type OidcLogoutNotice,
  settleOidcRevalidation,
} from './oidc-session'
import { oidcSignInPlugin, openOidcSession } from './oidc-sign-in'
import { cookies } from './oidc-test.fixture'

const MINUTE = 60_000
const DAY = 1440 * MINUTE
const TEN = Date.UTC(2026, 0, 5, 10)
const issuer = 'https://auth.example.test/api/auth'
const ada = { issuer, subject: 'subject-ada' }
const limits = { freshForMs: 15 * MINUTE, absoluteLifetimeMs: 60 * MINUTE }
const seconds = (time: number) => Math.floor(time / 1000)

beforeEach(() => {
  vi.useFakeTimers({ now: TEN, toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

async function newDatabase() {
  const database = createMemoryD1Binding()
  const db: KitRepoDb = drizzle(database)
  await db.run(sql`PRAGMA foreign_keys = ON`)
  for (const id of ['u-ada', 'u-admin']) {
    await db.run(
      sql`INSERT INTO user (id, name, email, created_at, updated_at) VALUES (${id}, 'Synthetic', ${`${id}@example.test`}, 0, 0)`,
    )
  }
  await bindOidcSubject(db, { ...ada, userId: 'u-ada' })
  return database
}

async function app({
  provider = false,
  mode = 'tracked',
  database,
}: {
  provider?: boolean
  mode?: CreateBetterAuthOpts['oidcSignIn']
  /** Shared by two versions of one App. */
  database?: Awaited<ReturnType<typeof newDatabase>>
} = {}) {
  database ??= await newDatabase()
  const db: KitRepoDb = drizzle(database)
  const onFirstSession = vi.fn()
  const auth = createBetterAuth({
    database,
    secret: 'test-tracked-app-secret-xxxxxxxxxxxxxxxx',
    baseURL: 'https://app.example.test',
    trustedOrigins: ['https://app.example.test'],
    oidcSignIn: mode,
    onFirstSession,
    ...(provider
      ? { oidcProvider: createOidcProvider({ loginPage: '/login', waitUntil: () => undefined }) }
      : {}),
  })
  const read = async (cookie: string) =>
    (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.session.id
  return {
    db,
    auth,
    read,
    onFirstSession,
    async open(sid: string, at = Date.now(), claims: object = {}) {
      vi.setSystemTime(at)
      const headers = await openOidcSession(auth, new Request('https://app.example.test/cb'), {
        ...ada,
        userId: 'u-ada',
        claims: { sid, iat: seconds(at), ...claims },
      })
      const cookie = cookies({ headers: headers as Headers })
      return { cookie, id: (await read(cookie)) as string }
    },
    check: (id: string, minutes: number, input = limits) =>
      checkOidcSession(db, id, { ...input, now: TEN + minutes * MINUTE }),
    settle: (sessionId: string, minutes: number, result: object) =>
      settleOidcRevalidation(auth, db, {
        ...(result as OidcSignInResult),
        revalidation: { sessionId, requestedAt: TEN + minutes * MINUTE },
      }),
    end: (notice: Partial<OidcLogoutNotice>) =>
      endOidcSessions(auth, db, { issuer, issuedAt: 0, ...notice } as OidcLogoutNotice),
  }
}

const verified = (sid: string, identity: object = {}) => ({
  status: 'verified',
  identity: { ...ada, claims: { sid }, ...identity },
})
const outage = { status: 'failed', code: 'temporarily_unavailable' }

describe('freshness', () => {
  it('counts from the last success, whatever the failed checks and the outage', async () => {
    const one = await app()
    const { id } = await one.open('s-1')
    expect(await one.check(id, 10)).toEqual({
      status: 'fresh',
      validatedAt: TEN,
      freshUntil: TEN + 15 * MINUTE,
    })
    // The outage starts at 10:10.
    for (const minutes of [10, 12, 14]) {
      expect(await one.settle(id, minutes, outage)).toBe('unavailable')
    }
    expect((await one.check(id, 15 - 1 / MINUTE)).status).toBe('fresh')
    expect(await one.check(id, 15)).toEqual({ status: 'stale', validatedAt: TEN })
    // A privileged route sets a shorter limit on the same validation.
    expect((await one.check(id, 10, { ...limits, freshForMs: MINUTE })).status).toBe('stale')
    // The provider is back: the same session continues, from the time of this check.
    expect(await one.settle(id, 25, verified('s-1'))).toBe('confirmed')
    expect(await one.check(id, 39)).toMatchObject({
      status: 'fresh',
      validatedAt: TEN + 25 * MINUTE,
    })
    expect((await one.check(id, 40)).status).toBe('stale')
  })

  it('never passes the absolute lifetime, and never goes back for a late answer', async () => {
    const one = await app()
    const { id } = await one.open('s-1')
    expect(await one.settle(id, 55, verified('s-1'))).toBe('confirmed')
    expect(await one.settle(id, 50, verified('s-1'))).toBe('confirmed')
    expect(await one.check(id, 59)).toEqual({
      status: 'fresh',
      validatedAt: TEN + 55 * MINUTE,
      freshUntil: TEN + 60 * MINUTE,
    })
    expect(await one.check(id, 60)).toEqual({ status: 'expired' })
  })

  it('refuses rather than trusts a limit that is not a number', async () => {
    const one = await app()
    const { id } = await one.open('s-1')
    const none = Number.NaN
    expect((await one.check(id, 0, { ...limits, freshForMs: none })).status).toBe('stale')
    expect((await one.check(id, 0, { ...limits, absoluteLifetimeMs: none })).status).toBe('expired')
  })
})

describe('revalidation', () => {
  it.each([
    ['no session at the issuer', { status: 'failed', code: 'login_required' }],
    ['a later sign-in at the issuer', verified('s-2')],
    ['another person', verified('s-1', { subject: 'subject-bob' })],
    ['another issuer', verified('s-1', { issuer: 'https://other.example.test' })],
  ])('closes only the asking session for %s', async (_name, result) => {
    const one = await app()
    const [asking, other] = [await one.open('s-1'), await one.open('s-other')]
    expect(await one.settle(asking.id, 1, result)).toBe('ended')
    expect(await one.read(asking.cookie)).toBeUndefined()
    expect(await one.read(other.cookie)).toBe(other.id)
  })

  it('does not revive a session that ended while the check was running', async () => {
    const one = await app()
    const { id, cookie } = await one.open('s-1')
    await one.end({ scope: 'session', sid: 's-1' })
    expect(await one.settle(id, 1, verified('s-1'))).toBe('ended')
    expect(await one.read(cookie)).toBeUndefined()
    expect(await one.check(id, 1)).toEqual({ status: 'untracked' })
  })

  it.each(['expired', 'cancelled', 'failed'])('changes nothing after %s', async (status) => {
    const one = await app()
    const { id, cookie } = await one.open('s-1')
    expect(await one.settle(id, 1, { status })).toBe('unavailable')
    expect(await one.read(cookie)).toBe(id)
  })
})

describe.each([{ provider: false }, { provider: true }])('logout notices, %o', (options) => {
  it('closes one issuer session once, and no later sign-in', async () => {
    const one = await app(options)
    const old = await one.open('s-1')
    const other = await one.open('s-other')
    const notice = { scope: 'session', sid: 's-1', issuedAt: seconds(TEN) } as const
    expect(await one.end({ ...notice, issuer: 'https://other.example.test' })).toBe(0)
    expect(await one.end(notice)).toBe(1)
    const later = await one.open('s-2', TEN + MINUTE)
    expect(await one.end(notice)).toBe(0)
    expect(await one.read(old.cookie)).toBeUndefined()
    expect(await one.read(other.cookie)).toBe(other.id)
    expect(await one.read(later.cookie)).toBe(later.id)
  })

  it('closes every earlier session of the subject, late or repeated, and no later one', async () => {
    const one = await app(options)
    const old = [await one.open('s-1'), await one.open('s-2', TEN + MINUTE)]
    const later = await one.open('s-3', TEN + 3 * MINUTE)
    const notice = {
      scope: 'account',
      subject: ada.subject,
      issuedAt: seconds(TEN + 2 * MINUTE),
    } as const
    expect(await one.end({ ...notice, subject: 'subject-bob' })).toBe(0)
    expect(await one.end(notice)).toBe(2)
    expect(await one.end(notice)).toBe(0)
    for (const { cookie } of old) expect(await one.read(cookie)).toBeUndefined()
    expect(await one.read(later.cookie)).toBe(later.id)
  })
})

it('asks the issuer again when a notice and a sign-in share a second', async () => {
  const one = await app()
  const { id, cookie } = await one.open('s-1')
  const notice = { scope: 'account', subject: ada.subject, issuedAt: seconds(TEN) } as const
  expect(await one.end(notice)).toBe(0)
  expect(await one.read(cookie)).toBe(id)
  expect((await one.check(id, 0)).status).toBe('stale')
  // The issuer tells the later sign-in from the one the notice ended.
  expect(await one.settle(id, 1, verified('s-1'))).toBe('confirmed')
  expect((await one.check(id, 1)).status).toBe('fresh')
})

it('leaves delegations to an App suspension, not to a logout', async () => {
  const one = await app()
  const generation = () =>
    one.db.get<{ g: number }>(sql`SELECT credential_generation AS g FROM user WHERE id = 'u-ada'`)
  const before = await generation()
  await one.open('s-1')
  expect(
    await one.end({ scope: 'account', subject: ada.subject, issuedAt: seconds(TEN) + 1 }),
  ).toBe(1)
  // API keys and hosted grants follow the account and this generation, not a browser session.
  expect(await generation()).toEqual(before)

  await one.db.run(
    sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('o-1', 'Org', 'org', 0)`,
  )
  for (const id of ['u-ada', 'u-admin']) {
    await one.db.run(
      sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${id}, 'o-1', ${id}, 'member', 0)`,
    )
  }
  const context = { actorUserId: 'u-admin', organizationId: 'o-1', targetUserId: 'u-ada' }
  const old = await one.open('s-2')
  expect(await disableAccount(one.db, context)).toBe(true)
  expect(await generation()).not.toEqual(before)
  expect(await enableAccount(one.db, context)).toBe(true)
  expect(await one.settle(old.id, 1, verified('s-2'))).toBe('ended')
  expect(await one.read(old.cookie)).toBeUndefined()
  const fresh = await one.open('s-3')
  expect(await one.read(fresh.cookie)).toBe(fresh.id)
})

it.each([
  [true, 'fresh', 1],
  ['tracked-auth-time', 'fresh', 1],
  [false, 'untracked', 0],
] as const)('composed directly with %s, answers %s', async (tracked, status, ended) => {
  const db: KitRepoDb = drizzle(await newDatabase())
  const auth = betterAuth({
    baseURL: 'https://app.example.test',
    secret: crypto.randomUUID(),
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    plugins: [oidcSignInPlugin(db, tracked)],
  })
  const headers = await openOidcSession(auth, new Request('https://app.example.test/cb'), {
    ...ada,
    userId: 'u-ada',
    claims: { sid: 's-1', iat: seconds(TEN), auth_time: seconds(TEN) },
  })
  const cookie = cookies({ headers: headers as Headers })
  const read = async () =>
    (await auth.api.getSession({ headers: new Headers({ cookie }) }))?.session.id
  const id = (await read()) as string
  expect((await checkOidcSession(db, id, { ...limits, now: TEN })).status).toBe(status)
  const notice = { scope: 'session', issuer, sid: 's-1', issuedAt: seconds(TEN) } as const
  expect(await endOidcSessions(auth, db, notice)).toBe(ended)
  expect(await read()).toBe(ended ? undefined : id)
})

it('opens no session it cannot track', async () => {
  const one = await app()
  const open = (claims?: object) =>
    openOidcSession(one.auth, new Request('https://app.example.test/cb'), {
      ...ada,
      userId: 'u-ada',
      claims,
    })
  await expect(open()).rejects.toThrow('sid')
  await expect(open({ iat: 1 })).rejects.toThrow('sid')
  await one.db.run(sql`DROP TABLE oidc_session`)
  await expect(open({ iat: 1, sid: 's-1' })).rejects.toThrow()
  expect(await one.db.get(sql`SELECT count(*) AS n FROM session`)).toEqual({ n: 0 })
  expect(one.onFirstSession).not.toHaveBeenCalled()
})

describe('authentication lifetime', () => {
  const MONTH = { freshForMs: DAY / 2, absoluteLifetimeMs: 30 * DAY }
  const anchored = { ...MONTH, authenticationLifetimeMs: 30 * DAY }
  const authenticated = { auth_time: seconds(TEN) }
  const deadline = TEN + 30 * DAY
  const day = (days: number) => TEN + days * DAY
  const anchoredApp = () => app({ mode: 'tracked-auth-time' })

  it('ends in every App at one instant, whenever each opened and whatever its silent checks', async () => {
    const [one, two] = [await anchoredApp(), await anchoredApp()]
    const first = await one.open('s-1', day(0), authenticated)
    const second = await two.open('s-1', day(29), authenticated)
    const late = 29.75 * 1440
    for (const [each, { id }] of [
      [one, first],
      [two, second],
    ] as const) {
      // The answer may even carry a later authentication: a silent check only renews freshness.
      const answer = verified('s-1', { claims: { sid: 's-1', auth_time: seconds(day(29)) } })
      expect(await each.settle(id, late, answer)).toBe('confirmed')
      expect(await checkOidcSession(each.db, id, { ...anchored, now: deadline - 1 })).toEqual({
        status: 'fresh',
        validatedAt: day(29.75),
        freshUntil: deadline,
      })
      expect(await checkOidcSession(each.db, id, { ...anchored, now: deadline })).toEqual({
        status: 'expired',
        reauthenticate: true,
      })
    }
    // Only a later authentication opens a longer session.
    const again = await two.open('s-2', deadline, { auth_time: seconds(deadline) })
    expect((await checkOidcSession(two.db, again.id, { ...anchored, now: deadline })).status).toBe(
      'fresh',
    )
  })

  it('keeps the stricter local limit, and refuses a limit that is not a number', async () => {
    const one = await anchoredApp()
    const { id } = await one.open('s-1', TEN, authenticated)
    const check = (input: object) =>
      checkOidcSession(one.db, id, { ...anchored, now: TEN + DAY, ...input })
    expect(await check({ absoluteLifetimeMs: DAY })).toEqual({ status: 'expired' })
    expect(await check({ now: TEN, absoluteLifetimeMs: DAY / 4 })).toMatchObject({
      freshUntil: TEN + DAY / 4,
    })
    expect((await check({ authenticationLifetimeMs: Number.NaN })).status).toBe('expired')
  })

  it.each([
    ['missing', {}],
    ['a string', { auth_time: String(seconds(TEN)) }],
    ['zero', { auth_time: 0 }],
    ['fractional', { auth_time: seconds(TEN) - 0.5 }],
    ['in milliseconds', { auth_time: TEN }],
    ['in milliseconds, like its token', { auth_time: TEN, iat: TEN }],
    ['later than its token', { auth_time: seconds(TEN) + 1 }],
    ['in the future, like its token', { auth_time: seconds(TEN) + 31, iat: seconds(TEN) + 31 }],
  ])('opens no session when auth_time is %s', async (_name, claims) => {
    const one = await anchoredApp()
    await expect(one.open('s-1', TEN, claims)).rejects.toThrow()
    expect(await one.db.get(sql`SELECT count(*) AS n FROM session`)).toEqual({ n: 0 })
    expect(one.onFirstSession).not.toHaveBeenCalled()
  })

  it('accepts an issuer clock slightly ahead', async () => {
    const one = await anchoredApp()
    const ahead = seconds(TEN) + 30
    const { id } = await one.open('s-1', TEN, { auth_time: ahead, iat: ahead })
    expect((await checkOidcSession(one.db, id, { ...anchored, now: TEN })).status).toBe('fresh')
  })

  it('bounds a session whose logout arrived during admission, until a check ends it', async () => {
    const one = await anchoredApp()
    expect(await one.end({ scope: 'session', sid: 's-1' })).toBe(0)
    const { id, cookie } = await one.open('s-1', day(29), authenticated)
    expect(await checkOidcSession(one.db, id, { ...anchored, now: deadline })).toMatchObject({
      status: 'expired',
    })
    expect(await one.settle(id, 29.1 * 1440, { status: 'failed', code: 'login_required' })).toBe(
      'ended',
    )
    expect(await one.read(cookie)).toBeUndefined()
  })

  it('upgrades a tracked App, keeping the deadlines it can prove', async () => {
    const one = await app()
    await one.db.run(sql`ALTER TABLE oidc_session DROP COLUMN auth_time`)
    // Without the set, tracking and its check work as before.
    const [kept, unknown] = [await one.open('s-1', day(20)), await one.open('s-2', day(20))]
    expect((await checkOidcSession(one.db, kept.id, { ...MONTH, now: day(20) })).status).toBe(
      'fresh',
    )

    await one.db.run(sql.raw(readKitSchemaSql('0047_oidc_session_auth_time.sql')))
    const check = (id: string, now: number) => checkOidcSession(one.db, id, { ...anchored, now })
    expect(await check(kept.id, day(20))).toEqual({ status: 'expired' })
    // The App had stored the verified claim of one session itself.
    await one.db.run(sql`CREATE TABLE app_sign_in (session_id TEXT PRIMARY KEY, auth_time INTEGER)`)
    await one.db.run(sql`INSERT INTO app_sign_in VALUES (${kept.id}, ${TEN})`)
    const copy = () =>
      one.db.run(sql`UPDATE oidc_session SET auth_time = (
        SELECT a.auth_time FROM app_sign_in a WHERE a.session_id = oidc_session.session_id
      ) WHERE auth_time IS NULL`)
    await expect(copy()).rejects.toThrow()
    await one.db.run(sql`UPDATE app_sign_in SET auth_time = auth_time / 1000`)
    await copy()
    // A repeated copy replaces no recorded time.
    await one.db.run(sql`UPDATE app_sign_in SET auth_time = auth_time + 1`)
    await copy()
    expect(await check(kept.id, day(20))).toMatchObject({ status: 'fresh' })
    expect(await check(kept.id, deadline)).toEqual({ status: 'expired', reauthenticate: true })
    expect(await check(unknown.id, day(20))).toEqual({ status: 'expired' })
  })

  it('holds the deadline while versions overlap, whichever one opened the session', async () => {
    const database = await newDatabase()
    const [before, baseline, later] = [
      await app({ database, mode: 'tracked' }),
      await app({ database, mode: 'tracked-auth-time' }),
      await app({ database, mode: 'tracked-auth-time' }),
    ]
    const check = (id: string, now: number) =>
      checkOidcSession(baseline.db, id, { ...anchored, now })
    // The rollback to the baseline has begun and every session was deleted once.
    await later.open('s-1', day(28), authenticated)
    await baseline.db.run(sql`DELETE FROM session`)

    // The outgoing version still admits on day 29, and its silent check is answered late.
    const { id } = await later.open('s-1', day(29), authenticated)
    expect(await check(id, day(29))).toMatchObject({ status: 'fresh' })
    expect(await later.settle(id, 30 * 1440 - 1, verified('s-1'))).toBe('confirmed')
    expect(await check(id, deadline - 1)).toMatchObject({ status: 'fresh', freshUntil: deadline })
    expect(await check(id, deadline)).toEqual({ status: 'expired', reauthenticate: true })
    expect(await baseline.settle(id, 30 * 1440, verified('s-1'))).toBe('confirmed')
    expect(await check(id, deadline)).toEqual({ status: 'expired', reauthenticate: true })

    // A version older than the baseline writes a row without evidence: refused at once, and a
    // silent check adds none.
    const old = await before.open('s-2', day(29))
    expect(await check(old.id, day(29))).toEqual({ status: 'expired' })
    expect(
      await baseline.settle(
        old.id,
        29 * 1440,
        verified('s-2', {
          claims: { sid: 's-2', ...authenticated },
        }),
      ),
    ).toBe('confirmed')
    expect(await check(old.id, day(29))).toEqual({ status: 'expired' })
    // That version is no rollback target: its own check knows nothing of the deadline.
    expect(await checkOidcSession(before.db, id, { ...MONTH, now: deadline })).not.toMatchObject({
      status: 'expired',
    })
  })

  it('leaves the standalone mode untracked, with or without the set', async () => {
    const one = await app({ mode: true })
    const { id, cookie } = await one.open('s-1', TEN, { sid: undefined })
    expect(await checkOidcSession(one.db, id, { ...anchored, now: TEN })).toEqual({
      status: 'untracked',
    })
    await one.db.run(sql`ALTER TABLE oidc_session DROP COLUMN auth_time`)
    expect(await one.read(cookie)).toBe(id)
    const again = await one.open('s-2')
    expect(await one.read(again.cookie)).toBe(again.id)
  })

  it('opens no session before its set is applied', async () => {
    const one = await anchoredApp()
    await one.db.run(sql`ALTER TABLE oidc_session DROP COLUMN auth_time`)
    await expect(one.open('s-1', TEN, authenticated)).rejects.toThrow()
    expect(await one.db.get(sql`SELECT count(*) AS n FROM session`)).toEqual({ n: 0 })
  })
})
