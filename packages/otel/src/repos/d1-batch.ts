import { executeD1Batch, type KitD1Database } from '@kit/db'
import type { SQL } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'

const dialect = new SQLiteSyncDialect()

/**
 * Run raw SQL statements in one D1 batch (one transaction) and return their results. Drizzle's
 * own `batch` cannot bind parameters of `db.run(sql)` items.
 */
export function runBatch(d1: KitD1Database, statements: readonly SQL[]) {
  const prepared = statements.map((statement) => {
    const query = dialect.sqlToQuery(statement)
    return d1.prepare(query.sql).bind(...query.params)
  })
  return executeD1Batch(d1, prepared)
}

/** Run raw SQL statements in one D1 batch and return each statement's changed row count. */
export async function runChangesBatch(
  d1: KitD1Database,
  statements: readonly SQL[],
): Promise<number[]> {
  const results = await runBatch(d1, statements)
  return results.map((result) => {
    const meta: unknown = 'meta' in result ? result.meta : undefined
    return meta && typeof meta === 'object' && 'changes' in meta && typeof meta.changes === 'number'
      ? meta.changes
      : 0
  })
}
