/**
 * SQLite-backed D1-compatible handle for @kit/tasks repo tests.
 * Applies the REAL Kit SQL (source: packages/db/kit-schema) with foreign keys ON, as D1
 * does — a hand-copied DDL without FKs would hide exactly the tenancy rules these tests prove.
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { drizzle } from 'drizzle-orm/d1'
import { onTestFinished } from 'vitest'
import { tasksDrizzleSchema } from '../drizzle-schema'

interface MemoryD1 {
  db: DrizzleD1Database<typeof tasksDrizzleSchema>
  sqlite: Database.Database
  boundParams: number[]
  close(): void
}

/**
 * `db` for the repos under test, `sqlite` for raw SQL (FK probes, row counts), `boundParams` the
 * bind count of every statement prepared with binds (D1 rejects more than ~100 per statement).
 */
export function createMemoryD1(): MemoryD1 {
  const sqlite = new Database(':memory:')
  const boundParams: number[] = []
  const { d1, close } = createMigratedSqliteD1(sqlite, onTestFinished, {
    onBind(parameterCount) {
      boundParams.push(parameterCount)
    },
  })
  return {
    db: drizzle(d1 as Parameters<typeof drizzle>[0], { schema: tasksDrizzleSchema }),
    sqlite,
    boundParams,
    close,
  }
}
