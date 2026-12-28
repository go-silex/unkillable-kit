#!/usr/bin/env bun
/**
 * CP-EXTRACT residency — apps must not own kit-generic tables or org policy.
 *
 * Env: EXTRACT_ROOT — monorepo root (self-test harness).
 * Exit: 0 clean · 1 violations
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { type Node, type Program, parseSync, Visitor } from 'oxc-parser'

const ROOT = resolve(process.env.EXTRACT_ROOT ?? join(import.meta.dirname, '../..'))

const SOURCE_EXT = new Set(['.ts', '.tsx'])
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.wrangler',
  'coverage',
  '.git',
  '.turbo',
  'build',
])

const SQLITE_TABLE_RE = /sqliteTable\s*\(\s*['"]([^'"]+)['"]/g

function rel(path: string): string {
  return relative(ROOT, path).split(sep).join('/')
}

function isSourceFile(name: string): boolean {
  if (name.endsWith('.d.ts')) return false
  if (/\.(test|spec)\.(ts|tsx)$/.test(name)) return false
  const dot = name.lastIndexOf('.')
  return SOURCE_EXT.has(name.slice(dot))
}

function walkSources(dir: string, out: string[]): void {
  if (!existsSync(dir)) return
  for (const ent of readdirSync(dir)) {
    if (SKIP_DIRS.has(ent)) continue
    const abs = join(dir, ent)
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (st.isDirectory()) walkSources(abs, out)
    else if (isSourceFile(ent)) out.push(abs)
  }
}

const appFiles: string[] = []
walkSources(join(ROOT, 'apps'), appFiles)

function collectKitGenericTables(): Set<string> {
  const names = new Set<string>()
  const pkgDir = join(ROOT, 'packages')
  const files: string[] = []
  walkSources(pkgDir, files)
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(SQLITE_TABLE_RE)) {
      const table = match[1]
      if (!table.startsWith('demo_')) names.add(table)
    }
  }
  return names
}

function scanAppSqliteViolations(kitTables: Set<string>): string[] {
  const violations: string[] = []
  for (const file of appFiles) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(SQLITE_TABLE_RE)) {
      const table = match[1]
      if (table.startsWith('demo_')) continue
      if (kitTables.has(table)) {
        violations.push(
          `${rel(file)}: kit-generic sqliteTable('${table}') belongs in packages/, not apps/`,
        )
      }
    }
  }
  return violations
}

function bodyImplementsOrgPolicy(body: Node): boolean {
  let policy = false
  // oxc walks any node; the published signature only names Program.
  new Visitor({
    Identifier(node) {
      if (node.name === 'findOrgById' || node.name === 'findMembership') policy = true
    },
    MemberExpression(node) {
      if (
        !node.computed &&
        node.object.type === 'Identifier' &&
        node.object.name === 'AppError' &&
        node.property.type === 'Identifier' &&
        node.property.name === 'notFound'
      )
        policy = true
    },
  }).visit(body as Program)
  return policy
}

function reportNamedFunction(
  relFile: string,
  node: { id: { name: string } | null; body: Node | null },
  violations: string[],
): void {
  const name = node.id?.name
  if (name === 'createOrgMiddleware' || name === 'createRequestAuthorization') {
    violations.push(
      `${relFile}: apps/ must not define ${name} — compose createRequestAuthorization from @kit/auth/hono`,
    )
    return
  }
  if (name === 'requireOrgContext' && node.body && bodyImplementsOrgPolicy(node.body)) {
    violations.push(
      `${relFile}: requireOrgContext must delegate to @kit/auth/hono, not implement org policy locally`,
    )
  }
}

function scanOrgPolicyViolations(): string[] {
  const violations: string[] = []
  for (const file of appFiles) {
    const relFile = rel(file)
    const text = readFileSync(file, 'utf8')
    const { program } = parseSync(relFile, text)
    const report = (node: { id: { name: string } | null; body: Node | null }) => {
      reportNamedFunction(relFile, node, violations)
    }
    new Visitor({
      FunctionDeclaration: report,
      FunctionExpression: report,
    }).visit(program)
  }
  return violations
}

const kitTables = collectKitGenericTables()
const violations = [...scanAppSqliteViolations(kitTables), ...scanOrgPolicyViolations()]

if (violations.length) {
  console.error('extract-residency: FAIL')
  for (const v of violations) console.error(`  ${v}`)
  process.exit(1)
}

console.log(`extract-residency: OK (${kitTables.size} kit-generic tables indexed)`)
process.exit(0)
