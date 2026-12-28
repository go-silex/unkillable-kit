/**
 * SQLite-backed D1-compatible handle using the real Kit SQL with foreign keys on.
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { onTestFinished } from 'vitest'
import { commentsDrizzleSchema } from '../drizzle-schema'

export function createMemoryD1() {
  const sqlite = new Database(':memory:')
  const { d1 } = createMigratedSqliteD1(sqlite, onTestFinished)
  return drizzle(d1 as Parameters<typeof drizzle>[0], { schema: commentsDrizzleSchema })
}
