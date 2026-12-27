import { executeD1Batch, type KitD1Database } from '@kit/db'
import type { SQL } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'

/**
 * Quotes names with backticks. D1 reads an unknown double-quoted name as a string, so a missing
 * column would silently become a constant; an unknown name in backticks is an error.
 */
class StrictNameDialect extends SQLiteSyncDialect {
  override escapeName(name: string): string {
    return `\`${name.replaceAll('`', '``')}\``
  }
}

export const dialect = new StrictNameDialect()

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

/** One batch result's changed row count. */
export function changesOf(result: object): number {
  const meta: unknown = 'meta' in result ? result.meta : undefined
  return meta && typeof meta === 'object' && 'changes' in meta && typeof meta.changes === 'number'
    ? meta.changes
    : 0
}

/** Run raw SQL statements in one D1 batch and return each statement's changed row count. */
export async function runChangesBatch(
  d1: KitD1Database,
  statements: readonly SQL[],
): Promise<number[]> {
  return (await runBatch(d1, statements)).map(changesOf)
}
