import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { createSqliteD1, type SqliteD1, type SqliteD1Options } from './sqlite-d1'

type Seed = (sqlite: Database.Database) => undefined

declare const templateBrand: unique symbol
export type MigratedSqliteTemplate = { readonly [templateBrand]: true }

export type SqliteTemplateClone = {
  sqlite: Database.Database
  d1: SqliteD1
  close: () => void
}

const snapshots = new WeakMap<MigratedSqliteTemplate, Buffer>()
type TemplateCache = Map<string, Map<string | undefined, MigratedSqliteTemplate>>
const unseeded: TemplateCache = new Map()
const seeded = new WeakMap<Seed, TemplateCache>()

/** Builds and caches a private snapshot for a migration scope and seed identity. */
export function createMigratedSqliteTemplate(
  migrationsDir: string,
  { through, seed }: { through?: string; seed?: Seed } = {},
): MigratedSqliteTemplate {
  const directory = resolve(migrationsDir)
  const cache = seed ? (seeded.get(seed) ?? new Map()) : unseeded
  const cached = cache.get(directory)?.get(through)
  if (cached) return cached

  const files = readdirSync(directory)
    .filter((file) => file.endsWith('.sql'))
    .sort()
  if (through !== undefined && !files.includes(through)) {
    throw new Error(`Migration through=${through} is not a migration file`)
  }

  const sqlite = new Database(':memory:')
  let snapshot: Buffer
  try {
    // Ensure an empty migration set can also be serialized.
    if (files.length === 0) sqlite.pragma('user_version = 0')
    sqlite.pragma('foreign_keys = ON')
    for (const file of files) {
      sqlite.exec(readFileSync(join(directory, file), 'utf8'))
      if (file === through) break
    }
    seed?.(sqlite)
    snapshot = sqlite.serialize()
  } finally {
    sqlite.close()
  }

  const template = {} as MigratedSqliteTemplate
  snapshots.set(template, snapshot)
  let scopes = cache.get(directory)
  if (!scopes) {
    scopes = new Map()
    cache.set(directory, scopes)
  }
  scopes.set(through, template)
  if (seed) seeded.set(seed, cache)
  return template
}

/** Opens an independent, foreign-key-enforcing clone of a migrated snapshot. */
export function cloneSqliteTemplate(
  template: MigratedSqliteTemplate,
  options: SqliteD1Options = {},
): SqliteTemplateClone {
  const snapshot = snapshots.get(template)
  if (!snapshot) throw new TypeError('Expected a template created by createMigratedSqliteTemplate')
  const sqlite = new Database(snapshot)
  try {
    sqlite.pragma('foreign_keys = ON')
    const d1 = createSqliteD1(sqlite, options)
    let closed = false
    const close = () => {
      if (closed) return
      sqlite.close()
      closed = true
    }
    return { sqlite, d1, close }
  } catch (error) {
    sqlite.close()
    throw error
  }
}
