/** A single-address consumer on the real Kit mount, with and without the `login_addresses` set. */
import { createSqliteD1 } from '@kit/db/testing'
import type Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import { findLoginAddressHolder, listUserLoginAddresses } from '../repos/login-addresses'
import { authApp } from '../test/login-address-mount'
import {
  insertSecondary,
  loginAddressRows,
  storeWithLoginAddresses,
  storeWithoutLoginAddresses,
} from '../test/login-address-stores'

const origin = 'https://auth.example.test'
const password = 'p'.repeat(16)

function mount(sqlite: Database.Database) {
  const d1 = createSqliteD1(sqlite)
  const db = drizzle(d1 as Parameters<typeof drizzle>[0])
  const auth = createBetterAuth({
    database: d1,
    secret: 'x'.repeat(40),
    baseURL: origin,
    trustedOrigins: [origin],
    useSecureCookies: false,
    allowPublicSignup: true,
  })
  const app = authApp(auth, db)
  const post = async (path: string, body: object) => {
    const response = await app.request(`${origin}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify(body),
    })
    return {
      status: response.status,
      body: await response.json(),
      cookies: response.headers.getSetCookie(),
    }
  }
  return { db, post }
}

/** Sign-up, sign-in and a duplicate sign-up, as an App using only primaries sees them. */
async function singleAddressJourney(sqlite: Database.Database) {
  const { post } = mount(sqlite)
  const signUp = await post('/sign-up/email', {
    email: 'ada@example.test',
    password,
    name: 'Ada',
  })
  const signIn = await post('/sign-in/email', { email: 'ADA@example.test', password })
  const duplicate = await post('/sign-up/email', {
    email: 'Ada@Example.test',
    password,
    name: 'Ada again',
  })
  const users = sqlite.prepare('SELECT id, email, email_verified FROM "user"').all()
  return {
    statuses: [signUp.status, signIn.status, duplicate.status],
    duplicate: duplicate.body.error?.code,
    signedIn: signIn.body.user?.id,
    users,
  }
}

describe('single-address consumer on the Kit mount', () => {
  it('signs up and signs in identically with and without the set', async () => {
    const withSet = storeWithLoginAddresses()
    const without = await singleAddressJourney(storeWithoutLoginAddresses())
    const adopted = await singleAddressJourney(withSet)

    expect(adopted.statuses).toEqual([200, 200, 400])
    expect(adopted.duplicate).toBe('VALIDATION_ERROR')
    expect([adopted.statuses, adopted.duplicate, adopted.users.length]).toEqual([
      without.statuses,
      without.duplicate,
      without.users.length,
    ])
    expect(adopted.users).toEqual([
      { id: adopted.signedIn, email: 'ada@example.test', email_verified: 0 },
    ])
    expect(loginAddressRows(withSet)).toEqual([
      { address: 'ada@example.test', user_id: adopted.signedIn, kind: 'primary' },
    ])
  })

  it('refuses a sign-up for an address another User holds as a secondary, like any taken address', async () => {
    const sqlite = storeWithLoginAddresses()
    const { db, post } = mount(sqlite)
    const first = await post('/sign-up/email', { email: 'ada@example.test', password, name: 'Ada' })
    expect(first.status).toBe(200)
    const holder = await findLoginAddressHolder(db, 'ada@example.test')
    if (!holder) throw new Error('sign-up did not reserve the primary')
    insertSecondary(sqlite, holder.userId, 'ada.work@example.test')

    const taken = await post('/sign-up/email', { email: 'ada@example.test', password, name: 'X' })
    const secondary = await post('/sign-up/email', {
      email: 'ADA.WORK@example.test',
      password,
      name: 'X',
    })
    expect(taken.status).toBe(400)
    expect(secondary.status).toBe(taken.status)
    expect(secondary.body.error).toEqual(taken.body.error)
    expect(secondary.cookies).toEqual([])
    expect(sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()).toBe(1)
    expect(await listUserLoginAddresses(db, holder.userId)).toEqual({
      primary: { address: 'ada@example.test', verified: false },
      secondaries: [{ address: 'ada.work@example.test' }],
    })
  })
})
