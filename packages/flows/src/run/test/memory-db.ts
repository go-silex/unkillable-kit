/**
 * SQLite-backed D1-compatible binding for @kit/flows/run driver tests.
 * Kit SQL source: packages/db/kit-schema (ADR-0027 D9).
 */

import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { createSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { onTestFinished } from 'vitest'

function closeAfterTest(sqlite: Database.Database): () => void {
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    sqlite.close()
  }
  onTestFinished(close)
  return close
}

function applyMigrations(sqlite: Database.Database) {
  for (const name of kitSchemaFiles()) sqlite.exec(readKitSchemaSql(name))
}

type MemoryDb = D1Database & { close(): void }

export function createMemoryDb(): MemoryDb {
  const sqlite = new Database(':memory:')
  const close = closeAfterTest(sqlite)
  sqlite.pragma('foreign_keys = ON')
  applyMigrations(sqlite)
  return Object.assign(createSqliteD1(sqlite), {
    close,
  }) as unknown as MemoryDb
}
