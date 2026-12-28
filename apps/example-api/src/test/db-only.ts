import { createDb } from '@kit/db'
import { schema } from '../db/schema'
import { createMemoryEnv } from './memory-env'

function createDbContext(seed?: 'tenancy' | 'demo-notes') {
  const env = createMemoryEnv(undefined, seed)
  const db = createDb(env.DB as unknown as D1Database, schema)
  return { env, db }
}

/** Migrated schema with no rows. */
export function createEmptyDb() {
  return createDbContext()
}

export function createSeededDemoDb() {
  return createDbContext('demo-notes')
}

export function createSeededTenancyDb() {
  return createDbContext('tenancy')
}
