/**
 * SQLite-backed D1-compatible handle for @kit/auth repo tests, using the real Kit SQL.
 */

import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/d1'
import { onTestFinished } from 'vitest'
import { baMember, baOrganization, kitAuthSchema } from '../better-auth-schema'
import type { KitRepoDb } from './db-type'

type MemoryD1Binding = Parameters<typeof drizzle>[0] & { close(): void }

/** The D1-shaped binding alone: two handles on one binding share rows, like two isolates. */
export function createMemoryD1Binding(): MemoryD1Binding {
  const sqlite = new Database(':memory:')
  const { d1, close } = createMigratedSqliteD1(sqlite, onTestFinished)
  // Repo tests seed rows without their parent records.
  sqlite.pragma('foreign_keys = OFF')
  return Object.assign(d1, { close }) as MemoryD1Binding
}

export type MemoryD1 = KitRepoDb & { close(): void }

export function createMemoryD1(binding: MemoryD1Binding = createMemoryD1Binding()): MemoryD1 {
  return Object.assign(
    drizzle(binding, {
      schema: { ...kitAuthSchema, organization: baOrganization, member: baMember },
    }),
    { close: binding.close },
  ) as MemoryD1
}
