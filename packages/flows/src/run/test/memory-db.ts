/**
 * SQLite-backed D1-compatible binding for @kit/flows/run driver tests.
 * Kit SQL source: packages/db/kit-schema (ADR-0027 D9).
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { onTestFinished } from 'vitest'

type MemoryDb = D1Database & { close(): void }

export function createMemoryDb(): MemoryDb {
  const sqlite = new Database(':memory:')
  const { d1, close } = createMigratedSqliteD1(sqlite, onTestFinished)
  return Object.assign(d1, { close }) as unknown as MemoryDb
}
