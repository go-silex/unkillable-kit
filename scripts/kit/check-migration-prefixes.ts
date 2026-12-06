#!/usr/bin/env bun
/**
 * Fail when two D1 migration filenames in the same journal share a numeric prefix.
 *
 * Parallel features often both claim the next `NNNN_` number; git merges without conflict,
 * then Wrangler applies both in an undefined relative order while D1 journals by filename.
 * Renaming an already-applied duplicate re-runs SQL — so already-applied pairs may be listed
 * in the grandfather registers instead of renamed.
 *
 * Env: MIGRATION_PREFIX_ROOT — override repository root (self-test harness).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { loadKitApps } from './lib/kit-apps.ts'
import {
  d1MigrationDirs,
  type JournalPathGuard,
  journalSqlNames,
  resolveMissing,
  wranglerOmissionPolicy,
} from './lib/wrangler-d1.ts'

const ROOT = resolve(process.env.MIGRATION_PREFIX_ROOT ?? join(import.meta.dirname, '../..'))
const KIT_REGISTER = 'config/kit/migration-prefix-grandfathered.txt'
const PRODUCT_REGISTER = 'config/product/migration-prefix-grandfathered.txt'
const PREFIX = /^(\d+)_.*\.sql$/

function rel(path: string): string {
  return relative(ROOT, path).split('\\').join('/')
}

function readRegister(path: string, errors: string[]): Set<string> {
  const abs = join(ROOT, path)
  if (!existsSync(abs)) return new Set()
  const out = new Set<string>()
  for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const file = trimmed.split(/\s+/)[0] ?? ''
    if (!file || /[*?[]/.test(file) || file.split('/').some((p) => p === '.' || p === '..')) {
      errors.push(`${path}:${i + 1}: invalid path`)
      continue
    }
    if (out.has(file)) {
      errors.push(`${path}:${i + 1}: duplicate ${file}`)
      continue
    }
    out.add(file)
  }
  return out
}

function migrationDir(
  base: string,
  path: string,
  guard: JournalPathGuard | undefined,
): string | undefined {
  const abs = resolve(base, path)
  if (!guard) {
    return existsSync(abs) && statSync(abs).isDirectory() ? abs : undefined
  }
  try {
    const physical = resolveMissing(base, path, guard)
    if (path.split('/').includes('..') && physical !== abs) resolveMissing(ROOT, abs, guard)
    return physical
  } catch {
    return undefined
  }
}

function addAppJournals(
  config: string,
  guard: JournalPathGuard | undefined,
  dirs: Set<string>,
  errors: string[],
): void {
  try {
    const base = dirname(config)
    for (const dir of d1MigrationDirs(config)) {
      const journal = migrationDir(base, dir, guard)
      if (journal) dirs.add(journal)
    }
  } catch (e) {
    errors.push(`${rel(config)}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function probeOutsideApps(
  config: string,
  guard: JournalPathGuard | undefined,
  errors: string[],
): void {
  try {
    for (const dir of d1MigrationDirs(config)) migrationDir(dirname(config), dir, guard)
  } catch (e) {
    errors.push(`${rel(config)}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function addLegacyAppJournals(
  appsDir: string,
  excluded: ReadonlySet<string>,
  guard: JournalPathGuard | undefined,
  dirs: Set<string>,
): void {
  for (const app of readdirSync(appsDir)) {
    const dir = join(appsDir, app)
    if (excluded.has(dir)) continue
    const journal = migrationDir(dir, 'migrations', guard)
    if (journal) dirs.add(journal)
  }
}

function collectDirs(omitted: string[], errors: string[]): string[] {
  const appsDir = join(ROOT, 'apps')
  if (!existsSync(appsDir)) return []
  const dirs = new Set<string>()
  const policy = wranglerOmissionPolicy(ROOT, omitted)
  for (const config of policy.configs(policy.guard ? ROOT : appsDir)) {
    if (!relative(ROOT, config).startsWith('apps/')) {
      probeOutsideApps(config, policy.guard, errors)
      continue
    }
    addAppJournals(config, policy.guard, dirs, errors)
  }
  addLegacyAppJournals(appsDir, policy.excluded, policy.guard, dirs)
  return [...dirs].sort()
}

function prefixOf(name: string): string | undefined {
  const match = PREFIX.exec(name)
  return match?.[1]
}

function checkDir(
  abs: string,
  guard: JournalPathGuard | undefined,
  grandfathered: Set<string>,
  used: Set<string>,
  findings: string[],
): void {
  const dir = rel(abs)
  const names = journalSqlNames(abs, guard)
  const byPrefix = new Map<string, string[]>()
  for (const name of names) {
    const prefix = prefixOf(name)
    if (!prefix) continue
    const key = String(Number(prefix))
    const list = byPrefix.get(key) ?? []
    list.push(name)
    byPrefix.set(key, list)
  }
  for (const [key, group] of [...byPrefix.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
    if (group.length < 2) continue
    const paths = group.map((name) => `${dir}/${name}`).sort()
    for (const path of paths) used.add(path)
    if (paths.every((path) => grandfathered.has(path))) continue
    findings.push(
      `${dir}: duplicate migration prefix ${key}: ${paths.join(', ')} — renumber before merge, or list every member in ${KIT_REGISTER} / ${PRODUCT_REGISTER} when already applied`,
    )
  }
}

function main(): number {
  const errors: string[] = []
  const findings: string[] = []
  const { omitted } = loadKitApps(ROOT)
  for (const app of omitted) {
    console.log(`migration-prefixes:check: skipped journal discovery for omitted Kit App ${app}`)
  }
  const grandfathered = new Set([
    ...readRegister(KIT_REGISTER, errors),
    ...readRegister(PRODUCT_REGISTER, errors),
  ])
  const used = new Set<string>()
  const policy = wranglerOmissionPolicy(ROOT, omitted)
  for (const abs of collectDirs(omitted, errors)) {
    checkDir(abs, policy.guard, grandfathered, used, findings)
  }
  for (const path of [...grandfathered].sort()) {
    if (used.has(path)) continue
    errors.push(
      `grandfathered ${path} is not a live duplicate-prefix member — remove it from the register`,
    )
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
