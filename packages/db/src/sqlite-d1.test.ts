import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { executeD1Batch, prepareD1BatchAssertion } from './index'
import { countD1RoundTrips, createSqliteD1 } from './test/sqlite-d1'

const MODULES_ROOT = dirname(fileURLToPath(import.meta.url))
// Fixed at the repository Worker baseline; this local binding contract does not assert deploy config.
const MINIFLARE_COMPATIBILITY_DATE = '2026-07-01'

type D1Result<T = unknown> = {
  success: boolean
  results: T[]
  meta?: { changes: number; last_row_id: number }
}

type Statement = {
  bind(...values: unknown[]): Statement
  first<T = unknown>(): Promise<T | null>
  run<T = unknown>(): Promise<D1Result<T>>
  all<T = unknown>(): Promise<D1Result<T>>
  raw<T = unknown>(): Promise<T[][]>
}

type D1 = {
  prepare(sql: string): Statement
  batch(statements: Statement[]): Promise<D1Result[]>
  exec(query: string): Promise<{ count: number; duration: number }>
  withSession?(constraint: 'first-primary'): Pick<D1, 'prepare' | 'batch'>
}

type Fixture = {
  d1: D1
  dispose(): Promise<void>
}

type Backend = {
  name: string
  create(): Promise<Fixture>
}

const backends: Backend[] = [
  {
    name: 'SQLite adapter',
    async create() {
      const sqlite = new Database(':memory:')
      return {
        d1: createSqliteD1(sqlite) as unknown as D1,
        async dispose() {
          sqlite.close()
        },
      }
    },
  },
  {
    name: 'local workerd D1',
    async create() {
      const miniflare = new Miniflare({
        workers: [
          {
            config: {
              name: 'sqlite-d1-contract',
              compatibilityDate: MINIFLARE_COMPATIBILITY_DATE,
              env: {
                DB: {
                  type: 'd1',
                  name: 'sqlite-d1-contract',
                  id: '00000000-0000-0000-0000-000000000001',
                },
              },
              manifest: {
                mainModule: 'worker.mjs',
                modulesRoot: MODULES_ROOT,
                modules: {
                  'worker.mjs': {
                    type: 'esm',
                    contents: "export default { fetch() { return new Response('ok') } }",
                  },
                },
              },
            },
          },
        ],
      })
      try {
        return {
          d1: (await miniflare.getD1Database('DB')) as unknown as D1,
          async dispose() {
            await miniflare.dispose()
          },
        }
      } catch (error) {
        await miniflare.dispose()
        throw error
      }
    },
  },
]

for (const backend of backends) {
  describe(`createSqliteD1 D1 contract: ${backend.name}`, () => {
    let fixture!: Fixture

    beforeAll(async () => {
      fixture = await backend.create()
    }, 30_000)

    beforeEach(async () => {
      const tables = await fixture.d1
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_'",
        )
        .all<{ name: string }>()
      for (const { name } of tables.results) {
        await fixture.d1.exec('DROP TABLE "' + name.replaceAll('"', '""') + '"')
      }
      await fixture.d1.exec(
        'CREATE TABLE entries (id INTEGER PRIMARY KEY, value TEXT UNIQUE NOT NULL)',
      )
    })

    afterAll(async () => {
      if (fixture) await fixture.dispose()
    })

    it('counts executions, not statement construction or the statements inside a batch', async () => {
      const measured = countD1RoundTrips(fixture.d1)
      const insert = measured.db.prepare('INSERT INTO entries (value) VALUES (?)')
      const insertions = [insert.bind('first'), insert.bind('second')]
      expect(measured.count).toBe(0)
      await measured.db.batch(insertions)
      expect(measured.count).toBe(1)

      const select = measured.db.prepare('SELECT value FROM entries ORDER BY id')
      expect(await select.first()).toEqual({ value: 'first' })
      expect(measured.count).toBe(2)
      await select.all()
      expect(measured.count).toBe(3)
      expect(await select.raw()).toEqual([['first'], ['second']])
      expect(measured.count).toBe(4)
      await insert.bind('third').run()
      expect(measured.count).toBe(5)
      await measured.db.exec("INSERT INTO entries (value) VALUES ('fourth')")
      expect(measured.count).toBe(6)
    })

    if (backend.name === 'local workerd D1') {
      it('includes D1 Session calls in the same request count', async () => {
        const measured = countD1RoundTrips(fixture.d1)
        const session = measured.db.withSession!('first-primary')
        const query = session.prepare('SELECT 1 AS value')
        expect(measured.count).toBe(0)
        await session.batch([query, query])
        expect(await query.first()).toEqual({ value: 1 })
        expect(measured.count).toBe(2)
        await fixture.d1.prepare('SELECT 1').first()
        expect(measured.count).toBe(2)
      })

      it.each([
        { scenario: 'commit', expected: 1, current: 'original', extra: null, commits: true },
        {
          scenario: 'stale revision',
          expected: 1,
          current: 'other writer',
          extra: null,
          commits: false,
        },
        {
          scenario: 'late assertion',
          expected: 2,
          current: 'original',
          extra: null,
          commits: false,
        },
        {
          scenario: 'database failure',
          expected: 1,
          current: 'original',
          // An identical engine error outside an assertion must still be a database error.
          extra: 'SELECT abs(-9223372036854775808)',
          commits: false,
        },
      ])(
        'preserves or rolls back effect, audit and receipt together: $scenario',
        async ({ expected, current, extra, commits }) => {
          const db = fixture.d1
          await db.exec(
            'CREATE TABLE audit (entry_id INTEGER NOT NULL);' +
              'CREATE TABLE receipts (entry_id INTEGER NOT NULL);' +
              "INSERT INTO entries VALUES (1, 'original');",
          )
          const before = prepareD1BatchAssertion(
            db,
            sql.raw('NOT EXISTS (SELECT 1 FROM entries WHERE id = ? AND value = ?)'),
            [1, 'original'],
          )
          const after = prepareD1BatchAssertion(
            db,
            sql.join([sql.raw('changes() <> '), sql.param(expected)]),
          )
          const statements = [
            before,
            db.prepare("UPDATE entries SET value = 'changed' WHERE id = 1 RETURNING value"),
            db.prepare('INSERT INTO audit VALUES (1) RETURNING entry_id'),
            db.prepare('INSERT INTO receipts VALUES (1) RETURNING entry_id'),
            after,
          ]
          if (current !== 'original') {
            // Another writer moves the row after planning but before the guarded batch runs.
            await db.prepare('UPDATE entries SET value = ? WHERE id = 1').bind(current).run()
          }
          if (extra) statements.push(db.prepare(extra))

          const result = executeD1Batch(db, statements)
          if (commits) {
            expect((await result).map((entry) => entry.results)).toEqual([
              [{ guard: null }],
              [{ value: 'changed' }],
              [{ entry_id: 1 }],
              [{ entry_id: 1 }],
              [{ guard: null }],
            ])
          } else {
            await expect(result).rejects.toThrow(/integer overflow/i)
          }

          const effects = await db
            .prepare(
              'SELECT value, (SELECT count(*) FROM audit) AS audits, ' +
                '(SELECT count(*) FROM receipts) AS receipts FROM entries WHERE id = 1',
            )
            .all()
          expect(effects.results).toEqual([
            commits
              ? { value: 'changed', audits: 1, receipts: 1 }
              : { value: current, audits: 0, receipts: 0 },
          ])
        },
      )
    }

    it('keeps each bound statement value independent in a batch', async () => {
      const insert = fixture.d1.prepare('INSERT INTO entries (value) VALUES (?)')

      await fixture.d1.batch([insert.bind('first'), insert.bind('second')])

      expect(
        await fixture.d1.prepare('SELECT value FROM entries ORDER BY id').raw<string>(),
      ).toEqual([['first'], ['second']])
    })

    it('executes writes through run, all, and batch with empty result rows', async () => {
      const results = [
        await fixture.d1.prepare("INSERT INTO entries (value) VALUES ('from-run')").run(),
        await fixture.d1.prepare("INSERT INTO entries (value) VALUES ('from-all')").all(),
        ...(await fixture.d1.batch([
          fixture.d1.prepare("INSERT INTO entries (value) VALUES ('first')"),
          fixture.d1.prepare("INSERT INTO entries (value) VALUES ('second')"),
        ])),
      ]

      expect(results).toHaveLength(4)
      for (const result of results) {
        expect(result).toMatchObject({ success: true, results: [], meta: { changes: 1 } })
      }
      expect(
        await fixture.d1.prepare('SELECT value FROM entries ORDER BY id').raw<string>(),
      ).toEqual([['from-run'], ['from-all'], ['first'], ['second']])
    })

    it('rolls back every write when a later batch statement fails', async () => {
      await expect(
        fixture.d1.batch([
          fixture.d1.prepare("INSERT INTO entries (value) VALUES ('kept')"),
          fixture.d1.prepare("INSERT INTO entries (value) VALUES ('kept')"),
        ]),
      ).rejects.toThrow()

      expect(await fixture.d1.prepare('SELECT value FROM entries').all()).toMatchObject({
        results: [],
        success: true,
      })
    })

    it('returns reader rows from run and all', async () => {
      await fixture.d1.prepare("INSERT INTO entries (value) VALUES ('readable')").run()

      const query = 'SELECT value FROM entries'
      const run = await fixture.d1.prepare(query).run<{ value: string }>()
      const all = await fixture.d1.prepare(query).all<{ value: string }>()

      for (const result of [run, all]) {
        expect(result).toMatchObject({ success: true, results: [{ value: 'readable' }] })
      }
      expect(await fixture.d1.prepare(query).first<{ value: string }>()).toEqual({
        value: 'readable',
      })
    })
  })
}
