import type { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'

// Better Auth tables an admission statement must not change, plus the schema.
// sqlite_* rows are internal: sqlite_sequence moves when a product table uses AUTOINCREMENT.
// A Better Auth table missing from this database is recorded as absent, not as an error.
const betterAuthTables = ['user', 'account', 'session', 'verification'] as const

export type StateQuery = {
  all(sql: string, ...params: string[]): Promise<readonly Record<string, unknown>[]>
  run(sql: string, userId: string): Promise<void>
}

const unchanged =
  'must leave Better Auth user, account, session and verification rows and the schema unchanged'

const schemaSql = [
  'SELECT quote(type) AS c0, quote(name) AS c1, quote(tbl_name) AS c2, quote(sql) AS c3',
  "FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
].join(' ')

const tablesSql = "SELECT name AS c0 FROM sqlite_schema WHERE type = 'table'"

function quoteIdent(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('unexpected SQL identifier')
  return `"${name}"`
}

function imageSql(table: string, columns: readonly string[]) {
  const cells = ['quote(rowid) AS c0'].concat(
    columns.map((column, index) =>
      ['quote(', quoteIdent(column), ') AS c', String(index + 1)].join(''),
    ),
  )
  return ['SELECT', cells.join(', '), 'FROM', quoteIdent(table), 'ORDER BY rowid'].join(' ')
}

function rowCells(row: Record<string, unknown>, width: number) {
  const values = []
  for (let index = 0; index < width; index++) values.push(String(row[`c${index}`]))
  return values
}

export async function protectedState(query: StateQuery) {
  const schema = (await query.all(schemaSql)).map((row) => rowCells(row, 4))
  const present = new Set((await query.all(tablesSql)).map((row) => String(row.c0)))
  const images = []
  for (const table of betterAuthTables) {
    if (!present.has(table)) {
      images.push([table, 'absent'])
      continue
    }
    quoteIdent(table)
    const columns = (
      await query.all('SELECT name AS c0 FROM pragma_table_info(?) ORDER BY cid', table)
    ).map((row) => String(row.c0))
    const rows = columns.length === 0 ? 'absent' : await query.all(imageSql(table, columns))
    const image = rows === 'absent' ? rows : rows.map((row) => rowCells(row, columns.length + 1))
    images.push([table, image])
  }
  return JSON.stringify({ schema, images })
}

export async function proveAdmission(
  query: StateQuery,
  sql: string,
  userId: string,
  prefix: string,
) {
  const before = await protectedState(query)
  try {
    await query.run(sql, userId)
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`${prefix} failed (${detail})`)
  }
  const sessionTable = await query.all(
    "SELECT count(*) AS c0 FROM sqlite_schema WHERE type = 'table' AND name = 'session'",
  )
  if (Number(sessionTable[0]?.c0) === 1) {
    const sessions = await query.all('SELECT count(*) AS c0 FROM session')
    assert.equal(Number(sessions[0]?.c0), 0, `${prefix} must not create a session`)
  }
  assert.equal(await protectedState(query), before, `${prefix} ${unchanged}`)
}

export function disableFixtureUser(
  db: Database,
  disableUserSql: string | undefined,
  identity: { subject: string; sessionId: string },
  label: string,
) {
  using sessionRow = db.prepare<{ token: string; user_id: string; expires_at: number }, [string]>(
    'SELECT token, user_id, expires_at FROM session WHERE id = ?',
  )
  const before = sessionRow.get(identity.sessionId)
  assert.ok(before, `${label}: expected the issued session before disabling the User`)
  if (disableUserSql !== undefined) {
    assert.ok(
      !disableUserSql.trim().replace(/;$/, '').includes(';'),
      `${label}: kitBetterAuthDisableUser must be one SQL statement with no internal semicolons`,
    )
    using disable = db.prepare<unknown, [string]>(disableUserSql)
    assert.equal(
      disable.paramsCount,
      1,
      `${label}: kitBetterAuthDisableUser must be one SQL statement taking the User id`,
    )
    disable.run(identity.subject)
  } else {
    try {
      db.query<unknown, [string]>('UPDATE user SET disabled = 1 WHERE id = ?').run(identity.subject)
    } catch (cause) {
      throw new Error(
        `${label}: declare kitBetterAuthDisableUser in the App's package.json to disable the User (${cause instanceof Error ? cause.message : String(cause)})`,
      )
    }
  }
  const user = db
    .query<{ disabled: number }, [string]>('SELECT disabled FROM user WHERE id = ?')
    .get(identity.subject)
  assert.equal(user?.disabled, 1, `${label}: kitBetterAuthDisableUser must disable the User`)
  const after = sessionRow.get(identity.sessionId)
  assert.ok(
    after &&
      after.token === before.token &&
      after.user_id === before.user_id &&
      after.expires_at === before.expires_at,
    `${label}: kitBetterAuthDisableUser must keep the session and leave its token, User id, and expiry unchanged so the refusal proves the account check`,
  )
}
