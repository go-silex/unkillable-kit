/** Passkeys through the public composition (ADR-0038), with an isolated authenticator. */
import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import { authApp, awaiting } from '../test/login-address-mount'
import { createAuthenticator } from '../test/passkey-authenticator'
import { passkeyBrowser } from '../test/passkey-browser'
import { createPasskeys } from './passkeys'

const ORIGIN = 'https://app.example.test'
const API = 'https://api.example.test'
const SIBLING = 'https://admin.app.example.test'
const MIGRATION = '0046_passkeys.sql'
const password = 'p'.repeat(16)

function store(files = kitSchemaFiles()) {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  sqlite.pragma('foreign_keys = ON')
  for (const file of files) sqlite.exec(readKitSchemaSql(file))
  return sqlite
}

/** Hands out browsers on one App; `before` completes ahead of each D1 statement. */
function mount(
  sqlite: Database.Database,
  options: { origin?: string; optIn?: boolean; before?: (query: string) => void } = {},
) {
  const { origin = ORIGIN, optIn = true, before } = options
  const plain = createSqliteD1(sqlite)
  const database: typeof plain = before
    ? {
        ...plain,
        prepare: (query) => awaiting(plain.prepare(query), query, async (sql) => before(sql)),
      }
    : plain
  const auth = createBetterAuth({
    database,
    secret: 'x'.repeat(40),
    baseURL: API,
    trustedOrigins: [ORIGIN, SIBLING],
    allowPublicSignup: true,
    ...(optIn ? { passkeys: createPasskeys({ rpName: 'Example', origin }) } : {}),
  })
  const app = authApp(auth, drizzle(database as Parameters<typeof drizzle>[0]))
  let calls = 0
  return () =>
    passkeyBrowser(
      origin,
      async (url, init) => {
        init.headers.set('cf-connecting-ip', `10.0.0.${calls++}`)
        const response = await app.request(url, init)
        const text = await response.text()
        return {
          status: response.status,
          headers: response.headers,
          body: text ? JSON.parse(text) : null,
        }
      },
      API,
    )
}

const rows = (sqlite: Database.Database, table: 'passkey' | 'session' | 'user') =>
  sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()

/** A User with a verified email, signed in by password. */
async function holder(
  sqlite: Database.Database,
  open: ReturnType<typeof mount>,
  email = 'ada@example.test',
) {
  const browser = open()
  const id = await browser.signUp(email, password)
  sqlite.prepare('UPDATE "user" SET email_verified = 1 WHERE id = ?').run(id)
  return { browser, id }
}

describe('enrollment', () => {
  it('adds a credential to the signed-in User and opens nothing else', async () => {
    const sqlite = store()
    const { browser, id } = await holder(sqlite, mount(sqlite))
    const before = { users: rows(sqlite, 'user'), sessions: rows(sqlite, 'session') }
    expect((await browser.registerOptions()).body).toMatchObject({
      rp: { id: 'app.example.test', name: 'Example' },
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    })
    const authenticator = createAuthenticator()
    const reply = await browser.enroll(authenticator, {}, { name: 'Laptop' })
    expect(reply.status).toBe(200)
    expect(reply.headers.getSetCookie().filter((cookie) => cookie.includes('session'))).toEqual([])
    expect(rows(sqlite, 'passkey')).toMatchObject([
      { user_id: id, credential_id: authenticator.id, name: 'Laptop' },
    ])
    expect({ users: rows(sqlite, 'user'), sessions: rows(sqlite, 'session') }).toEqual(before)
  })

  it('refuses a request to open a session with it', async () => {
    const sqlite = store()
    const { browser } = await holder(sqlite, mount(sqlite))
    expect(await browser.enroll(createAuthenticator(), {}, { createSession: true })).toMatchObject({
      status: 400,
      body: { code: 'ENROLLMENT_SESSION_REFUSED' },
    })
    expect(rows(sqlite, 'passkey')).toEqual([])
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it.each([
    ['an old session', 'UPDATE session SET created_at = created_at - 172800000', 403],
    ['a disabled User', 'UPDATE "user" SET disabled = 1', 401],
    ['a superseded session', 'UPDATE "user" SET credential_generation = 9', 401],
    ['an unverified email', 'UPDATE "user" SET email_verified = 0', 403],
    ['a deleted session', 'DELETE FROM session', 401],
  ])('refuses %s at either step', async (_case, change, status) => {
    const sqlite = store()
    const { browser } = await holder(sqlite, mount(sqlite))
    const options = await browser.registerOptions()
    const { challenge } = options.body as { challenge: string }
    sqlite.exec(change)
    expect((await browser.registerOptions()).status).toBe(status)
    const response = createAuthenticator().register({ challenge, origin: ORIGIN })
    const verified = await browser.call('POST', '/passkey/verify-registration', { response })
    expect(verified.status).toBe(status)
    expect(rows(sqlite, 'passkey')).toEqual([])
  })

  it.each([
    ['a User who was not verified', { userVerified: false }],
    ['a sibling origin', { origin: SIBLING }],
    ['the API origin', { origin: API }],
  ])('refuses %s', async (_case, tampering) => {
    const sqlite = store()
    const { browser } = await holder(sqlite, mount(sqlite))
    expect((await browser.enroll(createAuthenticator(), tampering)).status).toBe(400)
    expect(rows(sqlite, 'passkey')).toEqual([])
  })
})

describe('enrollment under a failing or changing store', () => {
  it('enrolls nobody the policy refuses, whichever session read fails', async () => {
    let reads = 0
    let failing = 0
    const sqlite = store()
    const { browser } = await holder(
      sqlite,
      mount(sqlite, {
        before: (query) => {
          if (/^select .* from "session"/i.test(query) && ++reads === failing)
            throw new Error('synthetic read failure')
        },
      }),
    )
    const authenticator = createAuthenticator()
    const { challenge } = (await browser.registerOptions()).body as { challenge: string }
    // The policy alone refuses `createSession`; the database would accept this holder.
    const verify = async () => {
      reads = 0
      const response = authenticator.register({ challenge, origin: ORIGIN })
      const body = { response, createSession: true }
      const reply = await browser.call('POST', '/passkey/verify-registration', body)
      expect(reply.status).toBeGreaterThanOrEqual(400)
      expect(rows(sqlite, 'passkey')).toEqual([])
      expect(rows(sqlite, 'session')).toHaveLength(1)
      return reads
    }
    const total = await verify()
    expect(total).toBeGreaterThan(1)
    for (failing = 1; failing <= total; failing++) await verify()
  })

  it.each([
    ['disabled', 'UPDATE "user" SET disabled = 1'],
    ['no longer verified', 'UPDATE "user" SET email_verified = 0'],
  ])('stores nothing for a User %s just before the write', async (_case, change) => {
    const sqlite = store()
    const open = mount(sqlite, {
      before: (query) => {
        if (/^insert into "passkey"/i.test(query)) sqlite.exec(change)
      },
    })
    const { browser } = await holder(sqlite, open)
    expect((await browser.enroll(createAuthenticator())).status).toBe(500)
    expect(rows(sqlite, 'passkey')).toEqual([])
  })
})

describe('ownership', () => {
  it('keeps a credential with the User who enrolled it', async () => {
    const sqlite = store()
    const open = mount(sqlite)
    const ada = await holder(sqlite, open)
    const bob = await holder(sqlite, open, 'bob@example.test')
    const authenticator = createAuthenticator()
    await ada.browser.enroll(authenticator)
    const enrolled = rows(sqlite, 'passkey')
    const [{ id }] = enrolled as [{ id: string }]

    expect((await bob.browser.enroll(authenticator)).status).toBe(500)
    expect((await bob.browser.call('GET', '/passkey/list-user-passkeys')).body).toEqual([])
    for (const [path, body] of [
      ['/passkey/update-passkey', { id, name: 'Taken' }],
      ['/passkey/delete-passkey', { id }],
    ] as const) {
      expect((await bob.browser.call('POST', path, body)).status).toBe(401)
      expect((await open().call('POST', path, body)).status).toBe(401)
    }
    expect(rows(sqlite, 'passkey')).toEqual(enrolled)

    const renamed = { id, name: 'Phone' }
    expect((await ada.browser.call('POST', '/passkey/update-passkey', renamed)).status).toBe(200)
    expect((await ada.browser.call('GET', '/passkey/list-user-passkeys')).body).toMatchObject([
      { id, name: 'Phone', userId: ada.id },
    ])
    sqlite.prepare('DELETE FROM "user" WHERE id = ?').run(ada.id)
    expect(rows(sqlite, 'passkey')).toEqual([])
  })

  it('leaves management to the configured origin', async () => {
    const sqlite = store()
    const { browser } = await holder(sqlite, mount(sqlite))
    await browser.enroll(createAuthenticator())
    const [{ id }] = rows(sqlite, 'passkey') as [{ id: string }]
    const refused = { status: 403, body: { code: 'PASSKEY_ORIGIN_REFUSED' } }
    for (const [method, path, body] of [
      ['GET', '/passkey/list-user-passkeys', undefined],
      ['GET', '/passkey/generate-register-options', undefined],
      ['POST', '/passkey/update-passkey', { id, name: 'Taken' }],
      ['POST', '/passkey/delete-passkey', { id }],
    ] as const)
      expect(await browser.call(method, path, body, { origin: SIBLING })).toMatchObject(refused)
    expect(rows(sqlite, 'passkey')).toMatchObject([{ id, name: null }])
  })

  it.each(['/passkey/list-user-passkeys', '/passkey/generate-register-options'])(
    'answers GET %s only to a page it can identify',
    async (path) => {
      const sqlite = store()
      const { browser } = await holder(sqlite, mount(sqlite))
      const refused = { status: 403, body: { code: 'PASSKEY_ORIGIN_REFUSED' } }
      const pages: HeadersInit[] = [
        {},
        { referer: 'not a url' },
        { referer: `${SIBLING}/settings` },
        { referer: `${ORIGIN}.evil.test/` },
        { origin: 'null', referer: `${ORIGIN}/settings` },
        { origin: SIBLING, referer: `${ORIGIN}/settings` },
      ]
      for (const page of pages)
        expect(await browser.call('GET', path, undefined, page)).toMatchObject(refused)
      const own = { referer: `${ORIGIN}/settings` }
      expect((await browser.call('GET', path, undefined, own)).status).toBe(200)
    },
  )

  it('refuses holder operations under Impersonation', async () => {
    const sqlite = store()
    const open = mount(sqlite)
    const ada = await holder(sqlite, open)
    const bob = await holder(sqlite, open, 'bob@example.test')
    await ada.browser.enroll(createAuthenticator())
    const [{ id }] = rows(sqlite, 'passkey') as [{ id: string }]
    sqlite.exec(
      "INSERT INTO organization (id, name, slug, created_at) VALUES ('org-1', 'Org', 'org', 0)",
    )
    sqlite
      .prepare(
        `INSERT INTO impersonation_sessions (id, session_id, actor_user_id, subject_user_id, organization_id, mode, created_at)
         SELECT 'imp-1', id, ?, user_id, 'org-1', 'write', 0 FROM session WHERE user_id = ?`,
      )
      .run(bob.id, ada.id)
    const refused = { status: 403, body: { code: 'HOLDER_SESSION_REQUIRED' } }
    expect(await ada.browser.registerOptions()).toMatchObject(refused)
    expect(await ada.browser.call('GET', '/passkey/list-user-passkeys')).toMatchObject(refused)
    expect(await ada.browser.call('POST', '/passkey/delete-passkey', { id })).toMatchObject(refused)
    expect(rows(sqlite, 'passkey')).toHaveLength(1)
  })
})

describe('sign-in', () => {
  it('opens an ordinary session for the same User', async () => {
    const sqlite = store()
    const open = mount(sqlite)
    const { browser, id } = await holder(sqlite, open)
    const authenticator = createAuthenticator()
    await browser.enroll(authenticator)
    const other = open()
    expect((await other.signIn(authenticator)).status).toBe(200)
    expect(await other.userId()).toBe(id)
    const [byPassword, byPasskey] = rows(sqlite, 'session') as Record<string, unknown>[]
    expect(Object.keys(byPasskey ?? {})).toEqual(Object.keys(byPassword ?? {}))
    expect(byPasskey?.credential_generation).toBe(byPassword?.credential_generation)
    expect(rows(sqlite, 'user')).toHaveLength(1)

    // A later credential change ends it like any other session.
    sqlite.exec('UPDATE "user" SET credential_generation = credential_generation + 1')
    expect(await other.userId()).toBeNull()
  })

  it.each([
    ['a User who was not verified', { userVerified: false }],
    ['a sibling origin', { origin: SIBLING }],
    ['the API origin', { origin: API }],
  ])('refuses %s', async (_case, tampering) => {
    const sqlite = store()
    const open = mount(sqlite)
    const { browser } = await holder(sqlite, open)
    const authenticator = createAuthenticator()
    await browser.enroll(authenticator)
    expect((await open().signIn(authenticator, tampering)).status).toBe(400)
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it('refuses a credential of another App on the same database', async () => {
    const sqlite = store()
    const { browser } = await holder(sqlite, mount(sqlite))
    const authenticator = createAuthenticator()
    await browser.enroll(authenticator)
    const admin = mount(sqlite, { origin: SIBLING })()
    expect((await admin.signIn(authenticator)).status).toBe(400)
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it('refuses an unknown credential and a disabled User', async () => {
    const sqlite = store()
    const open = mount(sqlite)
    const { browser } = await holder(sqlite, open)
    const authenticator = createAuthenticator()
    await browser.enroll(authenticator)
    expect((await open().signIn(createAuthenticator())).status).toBe(401)
    sqlite.exec('UPDATE "user" SET disabled = 1')
    expect((await open().signIn(authenticator)).status).toBe(401)
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it('gives no usable session to a User disabled after admission', async () => {
    const sqlite = store()
    let armed = false
    const open = mount(sqlite, {
      before: (query) => {
        if (armed && /^insert into "session"/i.test(query))
          sqlite.exec('UPDATE "user" SET disabled = 1')
      },
    })
    const { browser } = await holder(sqlite, open)
    const authenticator = createAuthenticator()
    await browser.enroll(authenticator)
    armed = true
    const other = open()
    await other.signIn(authenticator)
    sqlite.exec('UPDATE "user" SET disabled = 0')
    expect(await other.userId()).toBeNull()
  })
})

describe('removal', () => {
  /** Two enrolled devices; `during` runs just before the first statement matching `at`. */
  async function twoDevices(at: RegExp) {
    const sqlite = store()
    let during: (() => void) | undefined
    const open = mount(sqlite, {
      before: (query) => {
        if (!at.test(query)) return
        during?.()
        during = undefined
      },
    })
    const { browser } = await holder(sqlite, open)
    const [laptop, phone] = [createAuthenticator(), createAuthenticator()]
    await browser.enroll(laptop)
    await browser.enroll(phone)
    const removePhone = () =>
      sqlite.prepare('DELETE FROM passkey WHERE credential_id = ?').run(phone.id)
    const signInDuringRemoval = async () => {
      const other = open()
      during = removePhone
      const reply = await other.signIn(phone)
      expect(during).toBeUndefined()
      return { reply, userId: await other.userId() }
    }
    return { sqlite, open, browser, laptop, phone, signInDuringRemoval }
  }

  it('ends sign-in with that credential only', async () => {
    const { sqlite, open, browser, laptop, phone } = await twoDevices(/$^/)
    const onPhone = open()
    await onPhone.signIn(phone)
    const { id } = sqlite
      .prepare('SELECT id FROM passkey WHERE credential_id = ?')
      .get(phone.id) as { id: string }
    expect((await browser.call('POST', '/passkey/delete-passkey', { id })).status).toBe(200)

    expect((await open().signIn(phone)).status).toBe(401)
    expect((await open().signIn(laptop)).status).toBe(200)
    const credentials = { email: 'ada@example.test', password }
    expect((await open().call('POST', '/sign-in/email', credentials)).status).toBe(200)
    // Sessions already open stay open on both devices.
    expect(await browser.userId()).not.toBeNull()
    expect(await onPhone.userId()).not.toBeNull()
  })

  it('stops a sign-in in progress when it comes before admission', async () => {
    const { sqlite, signInDuringRemoval } = await twoDevices(/^update "passkey"/i)
    const { reply, userId } = await signInDuringRemoval()
    expect(reply).toMatchObject({ status: 401, body: { code: 'PASSKEY_NOT_FOUND' } })
    expect(userId).toBeNull()
    expect(rows(sqlite, 'session')).toHaveLength(1)
  })

  it('leaves a sign-in it follows, and refuses the next one', async () => {
    const { open, phone, signInDuringRemoval } = await twoDevices(/^insert into "session"/i)
    const { reply, userId } = await signInDuringRemoval()
    expect(reply.status).toBe(200)
    expect(userId).not.toBeNull()
    expect((await open().signIn(phone)).status).toBe(401)
  })
})

describe('composition', () => {
  it('leaves an App that opts out without schema or routes', async () => {
    const sqlite = store(kitSchemaFiles().filter((file) => file !== MIGRATION))
    const { browser, id } = await holder(sqlite, mount(sqlite, { optIn: false }))
    expect(await browser.userId()).toBe(id)
    for (const path of ['generate-register-options', 'generate-authenticate-options'])
      expect((await browser.call('GET', `/passkey/${path}`)).status).toBe(404)
  })

  it('adopts the set on a populated database without changing its Users', async () => {
    const sqlite = store(kitSchemaFiles().filter((file) => file !== MIGRATION))
    const { browser, id } = await holder(sqlite, mount(sqlite, { optIn: false }))
    const before = { users: rows(sqlite, 'user'), sessions: rows(sqlite, 'session') }
    sqlite.exec(readKitSchemaSql(MIGRATION))
    expect({ users: rows(sqlite, 'user'), sessions: rows(sqlite, 'session') }).toEqual(before)
    expect(await browser.userId()).toBe(id)
    const open = mount(sqlite)
    const adopted = open()
    await adopted.call('POST', '/sign-in/email', { email: 'ada@example.test', password })
    const authenticator = createAuthenticator()
    expect((await adopted.enroll(authenticator)).status).toBe(200)
    const other = open()
    await other.signIn(authenticator)
    expect(await other.userId()).toBe(id)
  })

  it('refuses an origin outside trustedOrigins at the factory call', () => {
    const sqlite = store([])
    expect(() => mount(sqlite, { origin: 'https://other.example.test' })).toThrow(
      'passkeys.origin must be listed in trustedOrigins',
    )
  })
})
