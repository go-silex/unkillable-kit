/**
 * SQLite-backed D1-compatible binding for @kit/flows/run driver tests.
 * Kit SQL source: packages/db/kit-schema (ADR-0027 D9).
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { onTestFinished } from 'vitest'

export function createMemoryDb(): D1Database {
  const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished)
  return d1 as unknown as D1Database
}
