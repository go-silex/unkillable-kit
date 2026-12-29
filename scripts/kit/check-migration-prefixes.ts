#!/usr/bin/env bun
/**
 * Fail when two D1 migration filenames in the same journal share a numeric prefix.
 *
 * Parallel features often both claim the next `NNNN_` number and git merges them without
 * conflict. The number then names two migrations, and environments that received the two
 * features in a different order applied them in a different order. D1 journals by filename, so
 * renaming an already-applied duplicate re-runs its SQL: an applied group is listed once in its
 * owner's register instead, and only that exact set of files passes.
 *
 * Register line: `<prefix> <file> <file>…` — every member's repo-relative path, one journal per
 * line, `#` starts a comment. Paths containing whitespace, `#`, glob characters or starting with
 * `@` use `@` followed by a percent-encoded path. Kit App journals go in the kit register,
 * Product App journals in the product register. A missing register accepts no group.
 *
 * Env: MIGRATION_PREFIX_ROOT — override repository root (self-test harness).
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { isUnderKitApp, loadKitApps } from './lib/kit-apps.ts'
import {
  discoverAppJournals,
  type JournalPathGuard,
  journalSqlNames,
  type RegisterOwner,
  wranglerOmissionPolicy,
} from './lib/wrangler-d1.ts'

const ROOT = resolve(process.env.MIGRATION_PREFIX_ROOT ?? join(import.meta.dirname, '../..'))
const KIT_REGISTER = 'config/kit/migration-prefix-grandfathered.txt'
const PRODUCT_REGISTER = 'config/product/migration-prefix-grandfathered.txt'
const PREFIX = /^(\d+)_.*\.sql$/

type IsKitApp = (path: string) => boolean
/** One register line: the exact duplicate group it accepts. */
type Row = { where: string; files: string[] }
/** Keyed by groupKey(journal, prefix). */
type Rows = Map<string, Row>
type Scan = {
  rows: Rows
  matched: Set<string>
  isKitApp: IsKitApp
  findings: string[]
}

function rel(path: string): string {
  return relative(ROOT, path).split('\\').join('/')
}

function prefixOf(name: string): string | undefined {
  return PREFIX.exec(name)?.[1]
}

/** `0013` and `13` are the same migration number. */
function numeric(prefix: string): string {
  return prefix.replace(/^0+(?=\d)/, '')
}

function groupKey(dir: string, prefix: string): string {
  return `${dir}@${numeric(prefix)}`
}

function rowToken(file: string): string {
  return /[\s#*?[]/.test(file) || file.startsWith('@') ? `@${encodeURIComponent(file)}` : file
}

function rowFile(token: string): string | undefined {
  if (!token.startsWith('@')) return token
  try {
    return decodeURIComponent(token.slice(1))
  } catch {
    return undefined
  }
}

function registerFor(dir: string, isKitApp: IsKitApp): string {
  return isKitApp(dir) ? KIT_REGISTER : PRODUCT_REGISTER
}

function fileProblem(file: string, dir: string, prefix: string): string | null {
  const parts = file.split('/')
  if (!file.endsWith('.sql') || parts.some((p) => ['', '.', '..'].includes(p))) {
    return `${file} is not a repo-relative .sql path`
  }
  if (posix.dirname(file) !== dir) return `${file} is not in ${dir}: one line per journal`
  const own = prefixOf(posix.basename(file))
  if (own !== undefined && numeric(own) === numeric(prefix)) return null
  return `${file} does not carry prefix ${prefix}`
}

/** A register holds its owner's App journals only, like the migrations-contract registers. */
function ownerProblem(dir: string, owner: RegisterOwner, isKitApp: IsKitApp): string | null {
  const expected = registerFor(dir, isKitApp)
  const actual = owner === 'kit' ? KIT_REGISTER : PRODUCT_REGISTER
  return expected === actual ? null : `${dir} is listed in ${actual}; it belongs in ${expected}`
}

function parseRow(
  text: string,
  owner: RegisterOwner,
  isKitApp: IsKitApp,
): { key: string; files: string[] } | string {
  const [prefix = '', ...tokens] = text.split(/\s+/)
  const decoded = tokens.map(rowFile)
  if (decoded.some((file) => file === undefined)) return `invalid encoded path in '${text}'`
  const files = decoded as string[]
  const [first] = files
  if (!/^\d+$/.test(prefix) || first === undefined || files.length < 2) {
    return `expected '<prefix> <file> <file>…' with every member of the group, got '${text}'`
  }
  const dir = posix.dirname(first)
  const bad = files.map((file) => fileProblem(file, dir, prefix)).find((p) => p !== null)
  if (bad) return bad
  if (new Set(files).size !== files.length) return `a file is listed twice in '${text}'`
  return ownerProblem(dir, owner, isKitApp) ?? { key: groupKey(dir, prefix), files: files.sort() }
}

function readRegister(
  path: string,
  owner: RegisterOwner,
  isKitApp: IsKitApp,
  rows: Rows,
  errors: string[],
): void {
  const abs = join(ROOT, path)
  if (!existsSync(abs)) return
  for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
    const text = line.replace(/#.*$/, '').trim()
    if (!text) continue
    const where = `${path}:${i + 1}`
    const row = parseRow(text, owner, isKitApp)
    if (typeof row === 'string') {
      errors.push(`${where}: ${row}`)
      continue
    }
    const prior = rows.get(row.key)
    if (prior) {
      errors.push(`${where}: same journal and prefix as ${prior.where}`)
      continue
    }
    rows.set(row.key, { where, files: row.files })
  }
}

function collectDirs(omitted: string[], errors: string[]) {
  const policy = wranglerOmissionPolicy(ROOT, omitted)
  if (!existsSync(join(ROOT, 'apps'))) return { dirs: [], guard: policy.guard }
  const dirs = new Set<string>()
  discoverAppJournals(
    ROOT,
    policy,
    ({ app, physical }) => {
      if (app && (policy.guard || (existsSync(physical) && statSync(physical).isDirectory())))
        dirs.add(physical)
    },
    (origin, error, legacy) => {
      if (legacy) throw error
      errors.push(`${rel(origin)}: ${error instanceof Error ? error.message : String(error)}`)
    },
    true,
  )
  return { dirs: [...dirs].sort(), guard: policy.guard }
}

function duplicateFinding(dir: string, paths: string[], row: Row | undefined, scan: Scan): string {
  const [first = ''] = paths
  const prefix = prefixOf(posix.basename(first)) ?? ''
  const head = `${dir}: duplicate migration prefix ${numeric(prefix)}: ${paths.join(', ')}`
  const guidance = scan.isKitApp(dir)
    ? 'the next free prefix'
    : 'a unique UTC timestamp prefix YYYYMMDDHHMM_ or the next free prefix to avoid parallel-branch collisions'
  if (row) {
    return `${head} — ${row.where} accepts only ${row.files.join(', ')}; give the new file ${guidance}`
  }
  return [
    `${head} — give the new file ${guidance} before merge.`,
    `  If every file is already applied to D1, add this line to ${registerFor(dir, scan.isKitApp)}:`,
    `  ${prefix} ${paths.map(rowToken).join(' ')}`,
  ].join('\n')
}

function checkDir(abs: string, guard: JournalPathGuard | undefined, scan: Scan): void {
  const dir = rel(abs)
  const byPrefix = new Map<string, string[]>()
  for (const name of journalSqlNames(abs, guard)) {
    const prefix = prefixOf(name)
    if (prefix === undefined) continue
    const key = groupKey(dir, prefix)
    byPrefix.set(key, [...(byPrefix.get(key) ?? []), `${dir}/${name}`])
  }
  for (const [key, group] of byPrefix) {
    if (group.length < 2) continue
    scan.matched.add(key)
    const paths = group.sort()
    const row = scan.rows.get(key)
    if (row && row.files.join('\n') === paths.join('\n')) continue
    scan.findings.push(duplicateFinding(dir, paths, row, scan))
  }
}

function main(): number {
  const errors: string[] = []
  const findings: string[] = []
  const { apps, omitted } = loadKitApps(ROOT)
  for (const app of omitted) {
    console.log(`migration-prefixes:check: skipped journal discovery for omitted Kit App ${app}`)
  }
  const isKitApp: IsKitApp = (path) => apps.some((app) => isUnderKitApp(path, app))
  const rows: Rows = new Map()
  readRegister(KIT_REGISTER, 'kit', isKitApp, rows, errors)
  readRegister(PRODUCT_REGISTER, 'product', isKitApp, rows, errors)
  const scan: Scan = { rows, matched: new Set(), isKitApp, findings }
  const { dirs, guard } = collectDirs(omitted, errors)
  for (const abs of dirs) checkDir(abs, guard, scan)
  for (const [key, row] of rows) {
    if (scan.matched.has(key)) continue
    errors.push(`${row.where}: no live duplicate group for this prefix — remove the line`)
  }
  for (const line of errors) console.error(`check-migration-prefixes: config error: ${line}`)
  for (const line of findings) console.error(`check-migration-prefixes: ${line}`)
  if (errors.length || findings.length) {
    console.error('check-migration-prefixes: FAIL')
    return 1
  }
  console.log('check-migration-prefixes: OK')
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(
    `check-migration-prefixes: config error: ${error instanceof Error ? error.message : String(error)}`,
  )
  process.exitCode = 1
}
