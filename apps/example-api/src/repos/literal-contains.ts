import { or, type SQL, type SQLWrapper, sql } from 'drizzle-orm'

/** Blank is no predicate. `%`, `_` and `!` stay literal; case stays SQLite LIKE. */
export function literalContains(
  raw: string | undefined,
  ...columns: [SQLWrapper, ...SQLWrapper[]]
): SQL | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const pattern = `%${trimmed.replace(/[!%_]/g, '!$&')}%`
  return or(...columns.map((column) => sql`${column} like ${pattern} escape '!'`))
}
