import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { isUniqueConstraintError } from '@kit/db'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { describe, expect, it, onTestFinished } from 'vitest'
import { baUser } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import {
  findLoginAddressHolder,
  listUserLoginAddresses,
  userLoginAddress,
} from '../repos/login-addresses'
import {
  insertSecondary,
  insertUser,
  loginAddressRows,
  repoDb,
  storeWithLoginAddresses,
  storeWithoutLoginAddresses,
  trimmedCodePoints,
} from '../test/login-address-stores'
import { loginAddressKey } from './schema'

function setup(path?: string) {
  const sqlite = storeWithLoginAddresses(path)
  insertUser(sqlite, 'u-ada', 'ada@example.test', true)
  insertUser(sqlite, 'u-bob', 'bob@example.test', false)
  insertSecondary(sqlite, 'u-ada', 'ada.work@example.test')
  return { sqlite, db: repoDb(sqlite) }
}

function provision(db: KitRepoDb, id: string, email: string) {
  return db
    .insert(baUser)
    .values({ id, name: 'Synthetic', email, emailVerified: true, createdAt: new Date(0) })
}

function userCount(sqlite: Database.Database): unknown {
  return sqlite.prepare('SELECT count(*) FROM "user"').pluck().get()
}

/** Drizzle wraps the driver error; the trigger's refusal is its cause. */
const outsideAscii = {
  cause: { message: expect.stringContaining('login_address: address outside printable ASCII') },
}

const ownership = [
  { address: 'ada.work@example.test', user_id: 'u-ada', kind: 'secondary' },
  { address: 'ada@example.test', user_id: 'u-ada', kind: 'primary' },
  { address: 'bob@example.test', user_id: 'u-bob', kind: 'primary' },
]

describe('login address ownership', () => {
  it('refuses a second holder through provisioning, whatever the case or surrounding whitespace', async () => {
    const { sqlite, db } = setup()
    for (const email of [
      'ADA@example.test',
      ' ada@example.test\n',
      '\u00a0Ada.Work@Example.test',
      'Bob@example.test',
    ]) {
      const error = await provision(db, 'u-new', email).catch((caught: unknown) => caught)
      expect(isUniqueConstraintError(error), email).toBe(true)
    }
    expect(userCount(sqlite)).toBe(2)
    expect(loginAddressRows(sqlite)).toEqual(ownership)
  })

  it('gives a held address to no other User under any conflict policy or upsert', () => {
    const { sqlite } = setup()
    sqlite
      .prepare(
        "INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES ('acc-ada', 'u-ada', 'credential', 'u-ada', 0, 0)",
      )
      .run()
    const state = () => ({
      users: sqlite.prepare('SELECT id, email FROM "user" ORDER BY id').all(),
      accounts: sqlite.prepare('SELECT id, user_id FROM account').all(),
      addresses: loginAddressRows(sqlite),
    })
    const before = state()
    const insertNew =
      "\"user\" (id, name, email, created_at, updated_at) VALUES ('u-new', 'New', ?, 0, 0)"
    const writes = ['ABORT', 'FAIL', 'IGNORE', 'REPLACE', 'ROLLBACK'].flatMap((policy) => [
      { policy, sql: ['INSERT OR', policy, 'INTO', insertNew].join(' ') },
      { policy, sql: ['UPDATE OR', policy, '"user" SET email = ? WHERE id = \'u-bob\''].join(' ') },
    ])
    const upserts = [
      ['INSERT INTO', insertNew, 'ON CONFLICT DO NOTHING'].join(' '),
      ['INSERT INTO', insertNew, 'ON CONFLICT (email) DO UPDATE SET name = excluded.name'].join(
        ' ',
      ),
      "INSERT INTO \"user\" (id, name, email, created_at, updated_at) VALUES ('u-bob', 'Bob', ?, 0, 0) ON CONFLICT (id) DO UPDATE SET email = excluded.email",
    ]
    // Another spelling of a primary, a secondary: refused by every writer.
    for (const email of ['ADA@example.test', ' ada@example.test', 'Ada.Work@example.test']) {
      for (const sql of [...writes.map((write) => write.sql), ...upserts]) {
        expect(() => sqlite.prepare(sql).run(email), sql + email).toThrow()
        expect(state(), sql + email).toEqual(before)
      }
    }
    // The exact stored spelling behaves as without the set: refused, or skipped by a policy that
    // skips duplicates, or applied to the holder's own row by an upsert. Nothing changes hands.
    for (const { policy, sql } of writes) {
      const run = () => sqlite.prepare(sql).run('ada@example.test')
      if (policy === 'IGNORE') expect(run().changes, sql).toBe(0)
      else expect(run, sql).toThrow()
      expect(state(), sql).toEqual(before)
    }
    expect(sqlite.prepare(upserts[0]!).run('ada@example.test').changes).toBe(0)
    expect(sqlite.prepare(upserts[1]!).run('ada@example.test').changes).toBe(1)
    expect(() => sqlite.prepare(upserts[2]!).run('ada@example.test')).toThrow()
    expect(state()).toEqual(before)

    // A replay skips an existing id after the insert guard has run. Neither holder may change.
    const replay = sqlite.prepare(
      `INSERT OR REPLACE INTO "user" (id, name, email, created_at, updated_at)
       VALUES ('u-bob', 'Replay', ?, 0, 0) ON CONFLICT (id) DO NOTHING`,
    )
    for (const email of ['ADA@example.test', ' Ada.Work@example.test ']) {
      expect(replay.run(email).changes).toBe(0)
      expect(state()).toEqual(before)
    }
    insertUser(sqlite, 'u-new', 'new@example.test')
    expect(sqlite.prepare('SELECT count(*) FROM login_address_guard').pluck().get()).toBe(0)
  })

  it('moves a primary only to an address no other User holds, releasing the former one', async () => {
    const { sqlite, db } = setup()
    const moveBob = (email: string) =>
      db.update(baUser).set({ email }).where(eq(baUser.id, 'u-bob'))

    const held = await moveBob('Ada.Work@example.test').catch((caught: unknown) => caught)
    expect(isUniqueConstraintError(held)).toBe(true)
    await moveBob('BOB@example.test')
    expect(loginAddressRows(sqlite)).toEqual(ownership)

    await moveBob('robert@example.test')
    expect(await findLoginAddressHolder(db, 'robert@example.test')).toEqual({
      userId: 'u-bob',
      kind: 'primary',
      verified: false,
    })
    expect(await findLoginAddressHolder(db, 'bob@example.test')).toBeNull()
    await provision(db, 'u-new', 'bob@example.test')
    expect(await findLoginAddressHolder(db, 'bob@example.test')).toMatchObject({ userId: 'u-new' })

    await db.update(baUser).set({ email: 'ada.work@example.test' }).where(eq(baUser.id, 'u-ada'))
    expect(await listUserLoginAddresses(db, 'u-ada')).toEqual({
      primary: { address: 'ada.work@example.test', verified: true },
      secondaries: [],
    })
  })

  it('holds a verified secondary for one User, in normalized form, and nothing pending', () => {
    const { sqlite } = setup()
    for (const address of ['ada@example.test', 'ada.work@example.test', 'bob@example.test']) {
      let error: unknown
      try {
        insertSecondary(sqlite, 'u-bob', address)
      } catch (caught) {
        error = caught
      }
      expect(isUniqueConstraintError(error), address).toBe(true)
    }
    for (const address of ['Bob2@example.test', ' bob2@example.test', 'zoë@example.test']) {
      expect(() => insertSecondary(sqlite, 'u-bob', address), address).toThrow(
        'CHECK constraint failed: login_address_normalized',
      )
    }
    expect(() =>
      sqlite
        .prepare(
          "INSERT INTO login_address (address, user_id, kind) VALUES ('bob2@example.test', 'u-bob', 'pending')",
        )
        .run(),
    ).toThrow('CHECK constraint failed')
    expect(() => insertSecondary(sqlite, 'u-missing', 'bob2@example.test')).toThrow(
      'FOREIGN KEY constraint failed',
    )
    expect(loginAddressRows(sqlite)).toEqual(ownership)
  })

  it('refuses an address outside printable ASCII before lower-casing it', async () => {
    const { sqlite, db } = setup()
    insertUser(sqlite, 'u-ky', 'ky@example.test')
    const characters = [...trimmedCodePoints, 0x0, 0x1f, 0x7f, 0x85, 0x130, 0x212a]
    for (const codePoint of characters) {
      const character = String.fromCharCode(codePoint)
      const email = `${character}w${codePoint}@example.test${character}`
      const id = `u-${codePoint}`
      if (loginAddressKey(email) === null) {
        await expect(provision(db, id, email), email).rejects.toMatchObject(outsideAscii)
      } else {
        await provision(db, id, email)
        expect(await userLoginAddress(db, id, email)).toEqual({ kind: 'primary', verified: true })
      }
    }
    await expect(provision(db, 'u-kelvin', '\u212Ay@example.test')).rejects.toMatchObject(
      outsideAscii,
    )
    await expect(
      db.update(baUser).set({ email: '\u212Ay@example.test' }).where(eq(baUser.id, 'u-ky')),
    ).rejects.toMatchObject(outsideAscii)
    expect(await findLoginAddressHolder(db, '\u212Ay@example.test')).toBeNull()
    expect(await findLoginAddressHolder(db, 'KY@example.test')).toMatchObject({ userId: 'u-ky' })
  })

  it('lets only one of two competing writers complete, even after both saw the address free', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'login-address-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'store.sqlite')
    setup(path)
    const [one, two] = [new Database(path), new Database(path)]
    onTestFinished(() => {
      one.close()
      two.close()
    })
    for (const connection of [one, two]) connection.pragma('foreign_keys = ON')
    const [first, other] = [repoDb(one), repoDb(two)]

    expect(await findLoginAddressHolder(first, 'eve@example.test')).toBeNull()
    expect(await findLoginAddressHolder(other, 'EVE@example.test')).toBeNull()
    await provision(first, 'u-eve', 'eve@example.test')
    const error = await provision(other, 'u-eve-2', 'EVE@example.test').catch(
      (caught: unknown) => caught,
    )
    expect(isUniqueConstraintError(error)).toBe(true)

    await provision(first, 'u-late', 'late@example.test')
    expect(() => insertSecondary(two, 'u-ada', 'late@example.test')).toThrow(
      'UNIQUE constraint failed: login_address.address',
    )
    expect(await findLoginAddressHolder(other, 'late@example.test')).toMatchObject({
      userId: 'u-late',
    })
  })

  it('releases every address of a deleted User through the existing cascade', async () => {
    const { sqlite, db } = setup()
    sqlite.prepare('DELETE FROM "user" WHERE id = ?').run('u-ada')
    expect(loginAddressRows(sqlite)).toEqual([ownership[2]])
    await provision(db, 'u-new', 'ada.work@example.test')
    await provision(db, 'u-new-2', 'ada@example.test')
    expect(await findLoginAddressHolder(db, 'ada.work@example.test')).toMatchObject({
      userId: 'u-new',
      kind: 'primary',
    })
  })
})

describe('login address server checks', () => {
  it('answer occupancy and verified ownership without listing other Users', async () => {
    const { db } = setup()
    expect(await findLoginAddressHolder(db, ' ADA@Example.test ')).toEqual({
      userId: 'u-ada',
      kind: 'primary',
      verified: true,
    })
    expect(await findLoginAddressHolder(db, 'Ada.Work@example.test')).toEqual({
      userId: 'u-ada',
      kind: 'secondary',
      verified: true,
    })
    expect(await findLoginAddressHolder(db, 'bob@example.test')).toEqual({
      userId: 'u-bob',
      kind: 'primary',
      verified: false,
    })
    expect(await findLoginAddressHolder(db, 'free@example.test')).toBeNull()

    expect(await userLoginAddress(db, 'u-ada', 'ADA.WORK@example.test')).toEqual({
      kind: 'secondary',
      verified: true,
    })
    expect(await userLoginAddress(db, 'u-bob', 'ada@example.test')).toBeNull()
    expect(await userLoginAddress(db, 'u-bob', 'bob@example.test')).toEqual({
      kind: 'primary',
      verified: false,
    })

    expect(await listUserLoginAddresses(db, 'u-ada')).toEqual({
      primary: { address: 'ada@example.test', verified: true },
      secondaries: [{ address: 'ada.work@example.test' }],
    })
    expect(await listUserLoginAddresses(db, 'u-bob')).toEqual({
      primary: { address: 'bob@example.test', verified: false },
      secondaries: [],
    })
    expect(await listUserLoginAddresses(db, 'u-missing')).toBeNull()
  })

  it('throw instead of answering free when the set is not applied', async () => {
    const sqlite = storeWithoutLoginAddresses()
    insertUser(sqlite, 'u-ada', 'ada@example.test')
    const db = repoDb(sqlite)
    for (const read of [
      findLoginAddressHolder(db, 'free@example.test'),
      userLoginAddress(db, 'u-ada', 'free@example.test'),
    ]) {
      const error = await read.catch((caught: unknown) => caught)
      expect(error).toMatchObject({ message: 'login address store unavailable' })
      // No address in the error, its cause chain or its properties (ADR-0031 D10).
      expect(inspect(error, { depth: null })).not.toContain('free@example.test')
    }
    await expect(findLoginAddressHolder(db, 'zoë@example.test')).rejects.toThrow()
    await expect(listUserLoginAddresses(db, 'u-ada')).rejects.toThrow()
  })
})
