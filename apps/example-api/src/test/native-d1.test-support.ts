import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { onTestFinished } from 'vitest'
import { getPlatformProxy, unstable_splitSqlQuery } from 'wrangler'

const migrationsDir = new URL('../../migrations/', import.meta.url)

export type NativeD1 = Readonly<{
  d1: D1Database
  /** Migration file names in apply order. */
  migrations: readonly string[]
  /** Applies every migration in order; `before` runs ahead of each file to seed an upgrade. */
  migrate(before?: (file: string) => Promise<void> | void): Promise<void>
}>

/** A `demo_items` row with fixed timestamps: app data written next to library statements. */
export function insertDemoItem(d1: D1Database, id: string, subject: string, label: string) {
  return d1
    .prepare(
      'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .bind(id, subject, id, label, 1_000, 1_000)
}

/** An app event row, written only if the previous statement of the batch changed one row. */
export function insertEventWhen(d1: D1Database, id: string, when: 'changes() = 1') {
  const statement = [
    'INSERT INTO demo_items (id, subject, code, label, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ? WHERE ',
    when,
  ].join('')
  return d1.prepare(statement).bind(id, 'event', id, 'marker-event', 1_000, 1_000)
}

/**
 * One throwaway single-binding native D1 (`DB`) through the local wrangler proxy, disposed with
 * the current test. Batch suites need native D1 atomicity, which the SQLite memory env does not prove.
 */
export async function createNativeD1(name: string): Promise<NativeD1> {
  const dir = await mkdtemp(join(tmpdir(), `kit-${name}-`))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'wrangler.json')
  await writeFile(
    configPath,
    JSON.stringify({
      name,
      compatibility_date: '2026-07-01',
      d1_databases: [{ binding: 'DB', database_name: name, database_id: 'local' }],
    }),
  )
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath,
    envFiles: [],
    persist: false,
    remoteBindings: false,
  })
  onTestFinished(() => proxy.dispose())
  const d1 = proxy.env.DB
  const migrations = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort()
  return {
    d1,
    migrations,
    async migrate(before) {
      for (const file of migrations) {
        await before?.(file)
        const sql = await readFile(new URL(file, migrationsDir), 'utf8')
        await d1.batch(unstable_splitSqlQuery(sql).map((statement) => d1.prepare(statement)))
      }
    },
  }
}
