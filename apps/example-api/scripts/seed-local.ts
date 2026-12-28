#!/usr/bin/env bun
import { Database, type SQLQueryBindings } from 'bun:sqlite'
/**
 * Local D1 seed for example-api (Wrangler Miniflare state).
 *
 *   bun run db:migrate   # schema only
 *   bun run db:seed      # idempotent users + notes
 *   bun run db:seed -- --reset
 *   bun run db:reset     # migrate + seed --reset
 *
 * Uses bun:sqlite against the local Miniflare D1 file so data is visible to
 * `wrangler dev`. An empty store is migrated by `bun run db:migrate`. A store
 * that already has `d1_migrations` is not altered. Tables with no journal are
 * refused. Login hashes are Better Auth scrypt (`seedBaDemoUsers`).
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { organizationRepresentationApps } from '@kit/auth/schema'
import { createDb, type KitD1Database, type KitD1Statement } from '@kit/db'
import { schema } from '../src/db/schema'
import { EXAMPLE_APP_ID } from '../src/lib/app-id'
import { SEED_NOTES, SEED_USERS } from '../src/seed/demo-data'
import { seedSampleBoard } from '../src/seed/sample-board'
import { seedDemoDatabase } from '../src/seed/seed-db'

const __dirname = dirname(fileURLToPath(import.meta.url))
const API_ROOT = join(__dirname, '..')
const args = new Set(process.argv.slice(2))
const persistIndex = process.argv.indexOf('--persist-to')
const persistArg =
  persistIndex === -1 ? join(API_ROOT, '.wrangler/state') : process.argv[persistIndex + 1]
if (!persistArg || persistArg.startsWith('--')) {
  throw new Error('--persist-to requires a directory')
}
const PERSIST_ROOT = resolve(persistArg)
const D1_DIR = join(PERSIST_ROOT, 'v3/d1/miniflare-D1DatabaseObject')
const RESET = args.has('--reset')
const JSON_OUT = args.has('--json')

/**
 * D1 accepts any `unknown` bind value; bun:sqlite only takes SQLite scalars.
 * Fail loudly at the boundary instead of handing bun a value it cannot bind.
 */
function toBindings(values: unknown[]): SQLQueryBindings[] {
  return values.map((value, i) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      typeof value === 'boolean' ||
      value instanceof Uint8Array
    ) {
      return value
    }
    throw new TypeError(
      `seed-local: bind param ${i} is not a SQLite value (${Object.prototype.toString.call(value)})`,
    )
  })
}

function makeStatement(sqlite: Database, sql: string): KitD1Statement {
  let binds: SQLQueryBindings[] = []
  const stmt: KitD1Statement = {
    bind(...a: unknown[]) {
      binds = toBindings(a)
      return stmt
    },
    // SQLite rows are untyped at runtime; the caller declares the row shape.
    async first<T = unknown>() {
      return (sqlite.prepare(sql).get(...binds) ?? null) as T | null
    },
    async run() {
      const info = sqlite.prepare(sql).run(...binds)
      return {
        success: true,
        meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
      }
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...binds), success: true }
    },
    async raw<T = unknown>() {
      return sqlite.prepare(sql).values(...binds) as T[][]
    },
  }
  return stmt
}

function tableNames(path: string): string[] {
  const sqlite = new Database(path, { readonly: true })
  try {
    return sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
      .all()
      .map((row) => {
        if (!row || typeof row !== 'object' || !('name' in row) || typeof row.name !== 'string') {
          throw new TypeError('seed-local: expected a name column')
        }
        return row.name
      })
  } finally {
    sqlite.close()
  }
}

function sqliteFiles(): string[] {
  mkdirSync(D1_DIR, { recursive: true })
  return readdirSync(D1_DIR)
    .filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
    .map((name) => join(D1_DIR, name))
}

function journaledFile(files: string[]): string | undefined {
  const journaled: string[] = []
  for (const file of files) {
    const names = tableNames(file)
    if (names.includes('d1_migrations')) {
      journaled.push(file)
      continue
    }
    if (names.length > 0) {
      throw new Error(
        `seed-local: ${file} has tables but no d1_migrations ledger; refusing to replay, skip, or reset`,
      )
    }
  }
  if (journaled.length > 1) {
    throw new Error('seed-local: more than one d1_migrations ledger; refusing to choose')
  }
  return journaled[0]
}

function migrateEmptyStore(): void {
  const result = spawnSync('bun', ['run', 'db:migrate', '--persist-to', PERSIST_ROOT], {
    cwd: API_ROOT,
    stdio: ['ignore', 2, 2],
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`seed-local: db:migrate exited ${result.status ?? result.signal}`)
  }
}

function openLocalD1() {
  let path = journaledFile(sqliteFiles())
  if (!path) {
    migrateEmptyStore()
    path = journaledFile(sqliteFiles())
  }
  if (!path) throw new Error('seed-local: db:migrate did not record d1_migrations')
  const sqlite = new Database(path)
  const d1: KitD1Database = {
    prepare(sql: string) {
      return makeStatement(sqlite, sql)
    },
    async batch(stmts: { run: () => Promise<unknown> }[]) {
      return Promise.all(stmts.map((s) => s.run()))
    },
    async exec(sql: string) {
      sqlite.exec(sql)
      return [{ success: true }]
    },
  }
  return { sqlite, d1, path }
}

async function main() {
  const { d1, path, sqlite } = openLocalD1()
  try {
    const db = createDb(d1, schema)
    const result = await seedDemoDatabase(db, { reset: RESET, environment: 'development' })
    await seedSampleBoard(db, Date.now())
    // Local demo opt-in only; preserve an explicit disablement when reseeding.
    await db
      .insert(organizationRepresentationApps)
      .values({ id: EXAMPLE_APP_ID, enabled: true })
      .onConflictDoNothing()
      .run()

    if (JSON_OUT) {
      console.log(JSON.stringify({ ok: true, db: path, ...result }, null, 2))
      return
    }

    console.log(`D1 local: ${path}`)
    console.log(RESET ? 'Mode: RESET + seed' : 'Mode: idempotent seed')
    console.log('')
    console.log('Users:')
    for (const u of result.users) {
      const plain = SEED_USERS.find((s) => s.id === u.id)
      const flag = u.created ? '+ created' : '= exists'
      console.log(`  ${flag}  ${u.email}  (${u.role})  id=${u.id}`)
      if (plain) console.log(`           password: ${plain.password}`)
    }
    console.log('')
    console.log('Notes:')
    for (const n of result.notes) {
      const flag = n.created ? '+ created' : '= exists'
      console.log(`  ${flag}  [${n.subject}] ${n.title}  (${n.id})`)
    }
    console.log('')
    console.log(`Seed notes defined: ${SEED_NOTES.length}`)
    console.log('')
    console.log('Modules (platform_modules):')
    for (const mod of result.modules) {
      const flag = mod.created ? '+ created' : '= exists'
      console.log(`  ${flag}  ${mod.id}  enabled=${mod.enabled}  configured=${mod.configured}`)
    }
    console.log('')
    console.log('Next: cd apps/example-api && bun run dev')
  } finally {
    sqlite.close()
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
