/**
 * SQLite-backed D1-compatible handle using the real Kit SQL with foreign keys on.
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { type DrizzleD1Database, drizzle } from 'drizzle-orm/d1'
import { onTestFinished } from 'vitest'
import { commentsDrizzleSchema } from '../drizzle-schema'

type MemoryD1 = DrizzleD1Database<typeof commentsDrizzleSchema> & { close(): void }

export function createMemoryD1(): MemoryD1 {
  const sqlite = new Database(':memory:')
  const { d1, close } = createMigratedSqliteD1(sqlite, onTestFinished)
  return Object.assign(
    drizzle(d1 as Parameters<typeof drizzle>[0], {
      schema: commentsDrizzleSchema,
    }),
    {
      close,
    },
  ) as MemoryD1
}
