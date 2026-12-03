import { type SQL, sql } from 'drizzle-orm'
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core'
import type { KitD1Database, KitD1Statement } from './index'

type D1BatchResult = { success: true; results: Record<string, unknown>[] }
type D1BatchBinding = Pick<KitD1Database, 'batch'>
const dialect = new SQLiteSyncDialect()

/** Prepare a read-only assertion that aborts the batch when the trusted SQL predicate is true. */
export function prepareD1BatchAssertion<S extends { bind(...values: unknown[]): S }>(
  db: { prepare(query: string): S },
  abortWhen: SQL,
  rawValues?: readonly unknown[],
): S {
  // SQLite evaluates CASE lazily; abs(minimum int64) raises a statement error.
  const query = dialect.sqlToQuery(
    sql.join([
      sql`SELECT CASE WHEN (`,
      abortWhen,
      sql`) THEN abs(-9223372036854775808) END AS guard`,
    ]),
  )
  if (rawValues && query.params.length !== 0) {
    throw new TypeError('D1 batch assertion cannot mix compiled and positional binds')
  }
  const values = rawValues ?? query.params
  const statement = db.prepare(query.sql)
  return values.length === 0 ? statement : statement.bind(...values)
}

/** Execute one native batch, preserving each statement's result slot and concrete metadata. */
export function executeD1Batch<R>(
  db: { batch(statements: KitD1Statement[]): Promise<R[]> },
  statements: KitD1Statement[],
): Promise<(R & D1BatchResult)[]>
export function executeD1Batch(
  db: D1BatchBinding,
  statements: KitD1Statement[],
): Promise<D1BatchResult[]>
export async function executeD1Batch(
  db: D1BatchBinding,
  statements: KitD1Statement[],
): Promise<D1BatchResult[]> {
  if (!db.batch) throw new Error('D1 batch is required')
  const results = await db.batch(statements)
  if (!Array.isArray(results) || results.length !== statements.length) {
    throw new Error('Unexpected D1 batch results')
  }
  for (const result of results) {
    if (result?.success !== true || !Array.isArray(result.results)) {
      throw new Error('Unexpected D1 batch results')
    }
  }
  return results
}
