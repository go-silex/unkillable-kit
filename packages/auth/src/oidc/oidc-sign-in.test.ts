/** @vitest-environment node */
import type { KitD1Database } from '@kit/db'
import { kitSchemaFiles } from '@kit/db/kit-schema'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it, vi } from 'vitest'
import { createBetterAuth } from '../better-auth-factory'
import { baAccount, baUser } from '../better-auth-schema'
import { disableAccount, enableAccount } from '../repos/account-state'
import type { KitRepoDb } from '../repos/db-type'
import { createMemoryD1Binding } from '../repos/memory-d1'
import { bindOidcSubject, findOidcUser } from '../repos/oidc-bindings'
import { migrateD1 } from '../test/local-d1'
import { openOidcSession } from './oidc-sign-in'
import { cookies } from './oidc-test.fixture'

const issuer = 'https://auth.example.test/api/auth'
const ada = { issuer, subject: 'subject-ada' }
const twin = { issuer, subject: 'subject-twin' }

const repo = (database: KitD1Database): KitRepoDb =>
  drizzle(database as Parameters<typeof drizzle>[0])

function insertUsers(db: KitRepoDb, ...ids: string[]) {
  return Promise.all(
    ids.map((id) =>
      db.run(
        sql`INSERT INTO user (id, name, email, created_at, updated_at) VALUES (${id}, 'Synthetic', ${`${id}@example.test`}, 0, 0)`,
      ),
    ),
  )
}

const bindings = (db: KitRepoDb) =>
  db.all(sql`SELECT issuer, subject, user_id AS userId FROM oidc_subject ORDER BY subject`)

/** One App: its own origin, cookie name, secret and store. */
async function app(name: string, ...userIds: string[]) {
  const database = createMemoryD1Binding()
  const db = repo(database)
  await insertUsers(db, ...userIds)
  const origin = `https://${name}.example.test`
  const onFirstSession = vi.fn()
  const input = {
    database,
    secret: `${name}-`.padEnd(40, 'x'),
    baseURL: origin,
    trustedOrigins: [origin],
    cookieName: `${name}_session`,
    onFirstSession,
  }
  const auth = createBetterAuth({ ...input, oidcSignIn: true })
  return {
    db,
    auth,
    onFirstSession,
    standalone: () => createBetterAuth(input),
    open: (subject: typeof ada, userId: string) =>
      openOidcSession(auth, new Request(`${origin}/callback`), { ...subject, userId }),
    session: (cookie: string) =>
      auth.api.getSession({
        headers: new Headers({ cookie }),
        query: { disableCookieCache: true, disableRefresh: true },
      }),
    sessions: () => db.get<{ n: number }>(sql`SELECT count(*) AS n FROM session`),
    post: (path: string, body: object) =>
      auth.handler(
        new Request(`${origin}/api/auth${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify(body),
        }),
      ),
  }
}

describe('subject bindings', () => {
  it('returns the same User after its profile changes, and keeps the User row', async () => {
    const { db } = await app('one', 'u-ada')
    expect(await findOidcUser(db, ada)).toEqual({ status: 'missing' })
    const before = await db.get(sql`SELECT * FROM user`)
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-ada' })).toBe('bound')
    expect(await db.get(sql`SELECT * FROM user`)).toEqual(before)
    await db.run(sql`UPDATE user SET email = 'renamed@example.test', name = 'Renamed'`)
    expect(await findOidcUser(db, ada)).toEqual({ status: 'active', userId: 'u-ada' })
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-ada' })).toBe('bound')
    expect(await bindings(db)).toEqual([{ ...ada, userId: 'u-ada' }])
  })

  it('refuses to move a subject, or to give a User a second subject of the issuer', async () => {
    const { db } = await app('one', 'u-ada', 'u-bob')
    await bindOidcSubject(db, { ...ada, userId: 'u-ada' })
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-bob' })).toBe('conflict')
    expect(await bindOidcSubject(db, { ...twin, userId: 'u-ada' })).toBe('conflict')
    expect(await findOidcUser(db, twin)).toEqual({ status: 'missing' })
    expect(await bindings(db)).toEqual([{ ...ada, userId: 'u-ada' }])

    // The same subject at another issuer is another person.
    const elsewhere = { ...ada, issuer: 'https://other.example.test' }
    expect(await findOidcUser(db, elsewhere)).toEqual({ status: 'missing' })
    expect(await bindOidcSubject(db, { ...elsewhere, userId: 'u-bob' })).toBe('bound')
  })

  it('keeps two subjects with the same email apart', async () => {
    const { db } = await app('one', 'u-ada')
    const claims = { email: 'u-ada@example.test', email_verified: true }
    const [first, second] = [
      { ...ada, claims },
      { ...twin, claims },
    ]
    expect(await findOidcUser(db, first)).toEqual({ status: 'missing' })
    await bindOidcSubject(db, { ...first, userId: 'u-ada' })
    expect(await findOidcUser(db, first)).toEqual({ status: 'active', userId: 'u-ada' })
    expect(await findOidcUser(db, second)).toEqual({ status: 'missing' })
  })

  it('refuses a missing or disabled User', async () => {
    const { db } = await app('one', 'u-ada')
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-none' })).toBe('ineligible')
    await db.run(sql`UPDATE user SET disabled = 1`)
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-ada' })).toBe('ineligible')
    expect(await bindings(db)).toEqual([])
    await db.run(sql`UPDATE user SET disabled = 0`)
    await bindOidcSubject(db, { ...ada, userId: 'u-ada' })
    await db.run(sql`UPDATE user SET disabled = 1`)
    expect(await findOidcUser(db, ada)).toEqual({ status: 'disabled', userId: 'u-ada' })
    expect(await bindOidcSubject(db, { ...ada, userId: 'u-ada' })).toBe('ineligible')
  })

  it('lets one of concurrent attempts win on workerd D1', async () => {
    const { worker } = await migrateD1(kitSchemaFiles())
    const db = repo(await worker.getD1Database('DB'))
    await insertUsers(db, 'u-ada', 'u-bob', 'u-cy')

    const users = await Promise.all(
      ['u-ada', 'u-bob'].map((userId) => bindOidcSubject(db, { ...ada, userId })),
    )
    expect(users.sort()).toEqual(['bound', 'conflict'])
    const holder = await findOidcUser(db, ada)
    if (holder.status !== 'active') throw new Error('no attempt won')
    const repeated = await Promise.all(
      [1, 2].map(() => bindOidcSubject(db, { ...ada, userId: holder.userId })),
    )
    expect(repeated).toEqual(['bound', 'bound'])

    const subjects = await Promise.all(
      ['s-1', 's-2'].map((subject) => bindOidcSubject(db, { issuer, subject, userId: 'u-cy' })),
    )
    expect(subjects.sort()).toEqual(['bound', 'conflict'])
    expect(await bindings(db)).toHaveLength(2)
  })

  it('gives a subject one User between a binding and a provider link on workerd D1', async () => {
    const { worker } = await migrateD1(kitSchemaFiles())
    const db = repo(await worker.getD1Database('DB'))
    await insertUsers(db, 'u-ada', 'u-bob')
    await db.update(baUser).set({ emailVerified: true })
    const attempt = async (subject: string, bindFirst: boolean) => {
      const link = async () => {
        try {
          await db.insert(baAccount).values({
            id: subject,
            accountId: subject,
            providerId: 'google',
            issuer: `${issuer}/${subject}`,
            userId: 'u-bob',
            updatedAt: new Date(0),
          })
          return 'linked'
        } catch {
          return 'refused'
        }
      }
      const bind = () =>
        bindOidcSubject(db, { issuer: `${issuer}/${subject}`, subject, userId: 'u-ada' })
      const outcomes = await Promise.all(bindFirst ? [bind(), link()] : [link(), bind()])
      return outcomes.sort().join()
    }
    for (const bindFirst of [true, false, true, false]) {
      expect(['bound,refused', 'conflict,linked']).toContain(
        await attempt(crypto.randomUUID(), bindFirst),
      )
    }
  })

  it('fails without the schema set, and leaves nothing after its User is deleted', async () => {
    const { db } = await app('one', 'u-ada')
    await bindOidcSubject(db, { ...ada, userId: 'u-ada' })
    await db.run(sql`PRAGMA foreign_keys = ON`)
    await db.run(sql`DELETE FROM user`)
    expect(await findOidcUser(db, ada)).toEqual({ status: 'missing' })
    expect(await bindings(db)).toEqual([])
    await db.run(sql`DROP TABLE oidc_subject`)
    await expect(findOidcUser(db, ada)).rejects.toThrow()
    await expect(bindOidcSubject(db, { ...ada, userId: 'u-ada' })).rejects.toThrow()
  })
})

describe('sessions', () => {
  it('keeps the User, cookie and Organization access of two Apps apart', async () => {
    const [one, two] = [await app('one', 'u-one'), await app('two', 'u-two')]
    await one.db.run(
      sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('o-one', 'One', 'one', 0)`,
    )
    await one.db.run(
      sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-one', 'o-one', 'u-one', 'member', 0)`,
    )
    await bindOidcSubject(one.db, { ...ada, userId: 'u-one' })
    expect(await two.open(ada, 'u-two')).toBeNull()
    await bindOidcSubject(two.db, { ...ada, userId: 'u-two' })

    const first = cookies({ headers: (await one.open(ada, 'u-one'))! })
    const second = cookies({ headers: (await two.open(ada, 'u-two'))! })
    expect(first).toMatch(/^__Host-one_session=/)
    expect(second).toMatch(/^__Host-two_session=/)
    expect(await one.session(first)).toMatchObject({ user: { id: 'u-one' } })
    expect(await two.session(second)).toMatchObject({ user: { id: 'u-two' } })
    expect(await two.session(first.replace('one_session', 'two_session'))).toBeNull()
    expect(await two.db.all(sql`SELECT * FROM member`)).toEqual([])
    expect(await one.db.all(sql`SELECT id, role FROM member`)).toEqual([
      { id: 'm-one', role: 'member' },
    ])
    expect(one.onFirstSession).toHaveBeenCalledOnce()
  })

  it('opens nothing for an unbound subject or a User other than the admitted one', async () => {
    const one = await app('one', 'u-ada', 'u-bob')
    expect(await one.open(ada, 'u-ada')).toBeNull()
    await bindOidcSubject(one.db, { ...ada, userId: 'u-ada' })
    expect(await one.open(ada, 'u-bob')).toBeNull()
    expect(await one.open(twin, 'u-ada')).toBeNull()
    expect(await one.sessions()).toEqual({ n: 0 })
  })

  it('ends on disable or a new credential generation, and does not revive', async () => {
    const one = await app('one', 'u-ada', 'u-admin')
    await one.db.run(
      sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-1', 'o', 'u-ada', 'member', 0), ('m-2', 'o', 'u-admin', 'owner', 0)`,
    )
    const change = { actorUserId: 'u-admin', organizationId: 'o', targetUserId: 'u-ada' }
    await bindOidcSubject(one.db, { ...ada, userId: 'u-ada' })
    const open = async () => cookies({ headers: (await one.open(ada, 'u-ada'))! })

    const disabled = await open()
    expect(await one.session(disabled)).toMatchObject({ user: { id: 'u-ada' } })
    expect(await disableAccount(one.db, change)).toBe(true)
    expect(await one.session(disabled)).toBeNull()
    expect(await one.open(ada, 'u-ada')).toBeNull()
    expect(await enableAccount(one.db, change)).toBe(true)
    expect(await one.session(disabled)).toBeNull()

    const stale = await open()
    await one.db.run(
      sql`UPDATE user SET credential_generation = credential_generation + 1 WHERE id = 'u-ada'`,
    )
    expect(await one.session(stale)).toBeNull()
    expect(await one.session(await open())).toMatchObject({ user: { id: 'u-ada' } })
  })

  it('is unreachable over HTTP and absent without the opt-in', async () => {
    const one = await app('one', 'u-ada')
    await bindOidcSubject(one.db, { ...ada, userId: 'u-ada' })
    for (const path of ['/open-oidc-session', '/openOidcSession', '/', '/virtual:', '/undefined']) {
      expect((await one.post(path, { ...ada, userId: 'u-ada' })).status).toBe(404)
    }
    expect(await one.sessions()).toEqual({ n: 0 })
    await expect(
      openOidcSession(one.standalone(), new Request('https://one.example.test/'), {
        ...ada,
        userId: 'u-ada',
      }),
    ).rejects.toThrow('oidcSignIn: true')
  })
})
