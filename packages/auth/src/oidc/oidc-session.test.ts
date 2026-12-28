/** @vitest-environment node */
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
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
import { openOidcSession } from './oidc-sign-in'
import { cookies } from './oidc-test.fixture'

const MINUTE = 60_000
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

async function app({ provider = false } = {}) {
  const database = createMemoryD1Binding()
  const db: KitRepoDb = drizzle(database)
  await db.run(sql`PRAGMA foreign_keys = ON`)
  for (const id of ['u-ada', 'u-admin']) {
    await db.run(
      sql`INSERT INTO user (id, name, email, created_at, updated_at) VALUES (${id}, 'Synthetic', ${`${id}@example.test`}, 0, 0)`,
    )
  }
  await bindOidcSubject(db, { ...ada, userId: 'u-ada' })
  const onFirstSession = vi.fn()
  const auth = createBetterAuth({
    database,
    secret: 'test-tracked-app-secret-xxxxxxxxxxxxxxxx',
    baseURL: 'https://app.example.test',
    trustedOrigins: ['https://app.example.test'],
    oidcSignIn: 'tracked',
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
    async open(sid: string, at = Date.now()) {
      vi.setSystemTime(at)
      const headers = await openOidcSession(auth, new Request('https://app.example.test/cb'), {
        ...ada,
        userId: 'u-ada',
        claims: { sid, iat: seconds(at) },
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
