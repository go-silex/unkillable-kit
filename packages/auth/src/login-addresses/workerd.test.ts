/** The `login_addresses` set on local workerd D1: migration, refusal messages and concurrent claims. */
import type { KitD1Database } from '@kit/db'
import { isUniqueConstraintError } from '@kit/db'
import { kitSchemaFiles } from '@kit/db/kit-schema'
import { drizzle } from 'drizzle-orm/d1'
import { describe, expect, it } from 'vitest'
import { baUser } from '../better-auth-schema'
import type { KitRepoDb } from '../repos/db-type'
import {
  countLoginAddressAdoptionConflicts,
  findLoginAddressAdoptionConflicts,
  findLoginAddressHolder,
  listUserLoginAddresses,
} from '../repos/login-addresses'
import { migrateD1 } from '../test/local-d1'
import { loginAddressesFile } from '../test/login-address-stores'
import { resetPasswordIdentifier } from '../verification-identifier'
import { promoteLoginAddress } from './promotion'
import { releaseRecovery, reserveRecovery } from './recovery'
import { completeLoginAddressProof, recordLoginAddressRequest } from './requests'
import { type LoginAddressKind, loginAddress } from './schema'

const before = kitSchemaFiles().filter((file) => file < loginAddressesFile)

async function localD1(files: string[]) {
  const { worker, apply } = await migrateD1(files)
  return { db: await worker.getD1Database('DB'), apply }
}

async function insertUser(db: KitD1Database, id: string, email: string, verified = true) {
  await db
    .prepare(
      'INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)',
    )
    .bind(id, 'Synthetic', email, verified ? 1 : 0)
    .run()
}

function repo(db: KitD1Database): KitRepoDb {
  return drizzle(db as Parameters<typeof drizzle>[0])
}

function provision(db: KitRepoDb, id: string, email: string) {
  return db.insert(baUser).values({ id, name: 'Synthetic', email, createdAt: new Date(0) })
}

describe('login_addresses on workerd D1', () => {
  it('upgrades a store with history, after a check the D1 authorizer accepts', async () => {
    const { db, apply } = await localD1(before)
    await insertUser(db, 'u-ada', 'Ada@Example.test')
    await insertUser(db, 'u-bob', ' bob@example.test ', false)
    const users = await db.prepare('SELECT * FROM "user" ORDER BY id').all()

    expect(await countLoginAddressAdoptionConflicts(repo(db))).toEqual({
      collidingAddresses: 0,
      collidingUsers: 0,
      unsupportedUsers: 0,
    })
    expect(await findLoginAddressAdoptionConflicts(repo(db))).toEqual({
      collisions: [],
      unsupported: [],
    })
    await apply([loginAddressesFile])

    expect((await db.prepare('SELECT * FROM "user" ORDER BY id').all()).results).toEqual(
      users.results,
    )
    expect(await repo(db).select().from(loginAddress).orderBy(loginAddress.address)).toMatchObject([
      { address: 'ada@example.test', userId: 'u-ada', kind: 'primary' },
      { address: 'bob@example.test', userId: 'u-bob', kind: 'primary' },
    ])
    expect(await listUserLoginAddresses(repo(db), 'u-bob')).toEqual({
      primary: { address: 'bob@example.test', verified: false },
      secondaries: [],
    })
  })

  it('fails the whole migration on a collision or an unsupported primary', async () => {
    const { db, apply } = await localD1(before)
    await insertUser(db, 'u-dup', 'dup@example.test')
    await insertUser(db, 'u-dup-2', 'DUP@example.test ')
    await insertUser(db, 'u-zoe', 'zoë@example.test')
    // GLOB stops at NUL: the printable prefix alone must not pass.
    await insertUser(db, 'u-nul', 'nul@example.test\u0000x')
    expect(await countLoginAddressAdoptionConflicts(repo(db))).toEqual({
      collidingAddresses: 1,
      collidingUsers: 2,
      unsupportedUsers: 2,
    })
    expect(await findLoginAddressAdoptionConflicts(repo(db))).toEqual({
      collisions: [['u-dup', 'u-dup-2']],
      unsupported: ['u-nul', 'u-zoe'],
    })

    await expect(apply([loginAddressesFile])).rejects.toThrow(/CHECK constraint failed/)
    const tables = await db
      .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%login_address%'")
      .all()
    expect(tables.results).toEqual([])

    await db.prepare("DELETE FROM \"user\" WHERE id IN ('u-dup-2', 'u-zoe', 'u-nul')").run()
    await apply([loginAddressesFile])
    expect(await findLoginAddressHolder(repo(db), 'DUP@example.test')).toEqual({
      userId: 'u-dup',
      kind: 'primary',
      verified: true,
    })
  })

  it('lets exactly one of concurrent claims to one address complete', async () => {
    const { db } = await localD1(kitSchemaFiles())
    await insertUser(db, 'u-ada', 'ada@example.test')
    const variants = [
      'race@example.test',
      'RACE@example.test',
      ' race@example.test',
      'Race@Example.test',
    ]
    const claims = await Promise.allSettled([
      ...variants.map((email, index) => provision(repo(db), `u-race-${index}`, email)),
      db
        .prepare(
          "INSERT INTO login_address (address, user_id, kind) VALUES (?, 'u-ada', 'secondary')",
        )
        .bind('race@example.test')
        .run(),
    ])
    expect(claims.filter((claim) => claim.status === 'fulfilled')).toHaveLength(1)
    for (const claim of claims) {
      if (claim.status === 'rejected') expect(isUniqueConstraintError(claim.reason)).toBe(true)
    }
    const holders = await db
      .prepare("SELECT count(*) AS n FROM login_address WHERE address = 'race@example.test'")
      .first('n')
    expect(holders).toBe(1)
    expect(await db.prepare('SELECT count(*) AS n FROM "user"').first('n')).toBe(
      claims[4]?.status === 'fulfilled' ? 1 : 2,
    )

    for (const email of ['zoë@example.test', 'nul@example.test\u0000x']) {
      await expect(insertUser(db, 'u-refused', email)).rejects.toThrow(
        'login_address: address outside printable ASCII',
      )
    }
  })

  it('completes one of concurrent proofs and claims of one address, consuming only its request', async () => {
    const { db } = await localD1(kitSchemaFiles())
    const holders = ['u-ada', 'u-bob', 'u-cy']
    const expiresAt = Date.now() + 60_000
    for (const userId of holders) {
      await insertUser(db, userId, `${userId}@example.test`)
      await recordLoginAddressRequest(repo(db), {
        userId,
        address: 'race@example.test',
        kind: 'secondary',
        proof: `digest-${userId}`,
        expiresAt,
      })
    }
    const now = Date.now()
    const [claim, ...proofs] = await Promise.allSettled([
      provision(repo(db), 'u-new', 'Race@example.test'),
      ...holders.map((userId) =>
        completeLoginAddressProof(repo(db), { userId, proof: `digest-${userId}`, now }),
      ),
    ])
    const outcomes = proofs.map((proof) => (proof.status === 'fulfilled' ? proof.value : proof))
    const won = outcomes.filter((outcome) => 'ok' in outcome && outcome.ok).length
    expect(won + (claim?.status === 'fulfilled' ? 1 : 0)).toBe(1)
    expect(outcomes.filter((outcome) => !('ok' in outcome && outcome.ok))).toEqual(
      Array(holders.length - won).fill({ ok: false, reason: 'unavailable' }),
    )
    if (claim?.status === 'rejected') expect(isUniqueConstraintError(claim.reason)).toBe(true)
    const owners = await db
      .prepare("SELECT count(*) AS n FROM login_address WHERE address = 'race@example.test'")
      .first('n')
    expect(owners).toBe(1)
    const pending = await db.prepare('SELECT count(*) AS n FROM login_address_request').first('n')
    expect(pending).toBe(holders.length - won)
  })

  it('consumes a proof on workerd D1 only with the write it made', async () => {
    const { db } = await localD1(kitSchemaFiles())
    const expiresAt = Date.now() + 60_000
    const request = (userId: string, address: string, kind: LoginAddressKind) =>
      recordLoginAddressRequest(repo(db), {
        userId,
        address,
        kind,
        proof: `d-${userId}`,
        expiresAt,
      })
    for (const userId of ['u-ada', 'u-bob']) {
      await insertUser(db, userId, `${userId}@example.test`)
      await request(userId, 'shared@example.test', 'secondary')
    }
    await insertUser(db, 'u-cy', 'Cy@example.test', false)
    await request('u-cy', 'cy@example.test', 'primary')
    const now = Date.now()
    const prove = (userId: string) =>
      completeLoginAddressProof(repo(db), { userId, proof: `d-${userId}`, now })

    const competing = await Promise.all([prove('u-ada'), prove('u-bob')])
    expect(competing.filter((outcome) => outcome.ok)).toHaveLength(1)
    expect(competing.filter((outcome) => !outcome.ok)).toEqual([
      { ok: false, reason: 'unavailable' },
    ])
    expect(await prove('u-cy')).toEqual({ ok: true, address: 'cy@example.test', kind: 'primary' })
    expect(await prove('u-cy')).toEqual({ ok: false, reason: 'invalid' })
    // Only the losing secondary request is left.
    expect(await db.prepare('SELECT count(*) AS n FROM login_address_request').first('n')).toBe(1)
  })

  it('promotes on workerd D1 in one batch, under the recovery guard, all or nothing', async () => {
    const { db } = await localD1(kitSchemaFiles())
    await insertUser(db, 'u-ada', 'ada@example.test')
    const secondaries = ['ada.home@example.test', 'ada.work@example.test']
    for (const address of secondaries) {
      await db
        .prepare(
          "INSERT INTO login_address (address, user_id, kind) VALUES (?, 'u-ada', 'secondary')",
        )
        .bind(address)
        .run()
    }
    const tables = [
      db.prepare('SELECT email, email_verified FROM "user"'),
      db.prepare('SELECT address, kind FROM login_address ORDER BY address'),
    ]
    const state = async () => (await db.batch(tables)).map(({ results }) => results)
    const promote = (address: string) =>
      promoteLoginAddress(repo(db), { userId: 'u-ada', address, now: Date.now() })

    // A reset handed to the primary holds it: the batch writes nothing.
    const token = crypto.randomUUID()
    await db
      .prepare(
        "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES ('t', ?, 'u-ada', ?, 0, 0)",
      )
      .bind(await resetPasswordIdentifier(token), Date.now() + 60_000)
      .run()
    const to = 'ada@example.test'
    const reservation = await reserveRecovery(repo(db), {
      userId: 'u-ada',
      to,
      token,
      tokenLifetime: 60_000,
    })
    if (!reservation) throw new Error('reservation refused')
    const before = await state()
    expect(await promote('ada.work@example.test')).toEqual({
      ok: false,
      reason: 'recovery-in-progress',
    })
    expect(await state()).toEqual(before)
    await releaseRecovery(repo(db), reservation.id)

    // A switch that fails after the demotion leaves the demotion undone.
    await db
      .prepare(
        'CREATE TRIGGER fail_primary_switch BEFORE UPDATE OF email ON "user" BEGIN SELECT RAISE(ABORT, \'primary switch failed\'); END',
      )
      .run()
    await expect(promote('ada.work@example.test')).rejects.toThrow()
    expect(await state()).toEqual(before)
    await db.prepare('DROP TRIGGER fail_primary_switch').run()

    // Competing promotions each commit whole: the last decides, one primary throughout.
    const outcomes = await Promise.all(secondaries.map(promote))
    expect(outcomes.every((outcome) => outcome.ok)).toBe(true)
    const [[user], rows] = (await state()) as [
      [{ email: string; email_verified: number }],
      { address: string; kind: string }[],
    ]
    const primaries = rows.filter((row) => row.kind === 'primary')
    expect(primaries).toEqual([{ address: user.email, kind: 'primary' }])
    expect(user.email_verified).toBe(1)
    expect(rows.map((row) => row.address)).toEqual([...secondaries, to].sort())
  })

  it('gives a held address to no other User under the conflict policies D1 runs', async () => {
    const { db } = await localD1(kitSchemaFiles())
    await insertUser(db, 'u-ada', 'ada@example.test')
    await insertUser(db, 'u-bob', 'bob@example.test')
    await db
      .prepare(
        "INSERT INTO login_address (address, user_id, kind) VALUES ('ada.work@example.test', 'u-ada', 'secondary')",
      )
      .run()
    // One batch reads both tables: one round trip per check instead of two.
    const tables = [
      db.prepare('SELECT id, email FROM "user" ORDER BY id'),
      db.prepare('SELECT address, user_id, kind FROM login_address ORDER BY address'),
    ]
    const state = async () => (await db.batch(tables)).map(({ results }) => results)
    const before = await state()
    const cases = ['ABORT', 'FAIL', 'IGNORE', 'REPLACE'].flatMap((policy) =>
      [
        ['INSERT OR', policy, 'INTO "user" (id, name, email, created_at, updated_at)'].join(' ') +
          " VALUES ('u-new', 'New', ?, 0, 0)",
        ['UPDATE OR', policy, '"user" SET email = ? WHERE id = \'u-bob\''].join(' '),
      ].flatMap((sql) =>
        ['ada@example.test', 'ADA@example.test '].map((email) => ({
          sql,
          email,
          // Only an exact duplicate under OR IGNORE is skipped, as without the set.
          skipped: policy === 'IGNORE' && email === 'ada@example.test',
        })),
      ),
    )
    for (const { sql, email, skipped } of cases) {
      const run = db.prepare(sql).bind(email).run()
      if (skipped) await run
      else await expect(run, sql + email).rejects.toThrow()
      expect(await state(), sql + email).toEqual(before)
    }
    const replay = db.prepare(
      `INSERT OR REPLACE INTO "user" (id, name, email, created_at, updated_at)
       VALUES ('u-bob', 'Replay', ?, 0, 0) ON CONFLICT (id) DO NOTHING`,
    )
    for (const email of ['ADA@example.test', ' Ada.Work@example.test ']) {
      await replay.bind(email).run()
      expect(await state()).toEqual(before)
    }
    await insertUser(db, 'u-next', 'next@example.test')
    expect(await findLoginAddressHolder(repo(db), 'next@example.test')).toMatchObject({
      userId: 'u-next',
      kind: 'primary',
    })
  })
})
