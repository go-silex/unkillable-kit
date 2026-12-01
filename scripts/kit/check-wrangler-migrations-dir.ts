#!/usr/bin/env bun
// Fail closed if a Wrangler config or its D1 migration path uses packages/ or an omitted App.
import { statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { type KitApps, loadKitApps } from './lib/kit-apps.ts'
import {
  d1MigrationDirs,
  inheritedWranglerApps,
  type JournalPathGuard,
  journalSqlNames,
  resolveMissing,
  wranglerOmissionPolicy,
  wranglerRealpath,
} from './lib/wrangler-d1.ts'

const rootOverride = process.env.WRANGLER_MIG_ROOT
const root = rootOverride || resolve(import.meta.dirname, '../..')
const within = (base: string, path: string) => path === base || path.startsWith(`${base}/`)
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const report = (error: unknown) => console.error(`check-wrangler-migrations-dir: ${message(error)}`)

if (rootOverride?.includes('\uFFFD')) {
  report('WRANGLER_MIG_ROOT: ambiguous path encoding')
  process.exit(2)
}

function checkDir(
  file: string,
  configDir: string,
  raw: string,
  packages: string,
  guard: JournalPathGuard | undefined,
): boolean {
  let resolved: string
  try {
    resolved = resolveMissing(configDir, raw, guard)
    if (guard && !within(packages, resolved)) journalSqlNames(resolved, guard)
  } catch (error) {
    report(guard ? `${file}: ${message(error)}` : error)
    console.error(`error: ${file}: cannot resolve migrations_dir=${raw}`)
    return false
  }
  if (!within(packages, resolved)) return true
  console.error(`error: ${file}: migrations_dir=${raw} resolves to ${resolved}`)
  console.error(
    '  packages/ is never an apply path (Kit SQL source, sketches) — journal is apps/<api>/migrations (ADR-0008, ADR-0027)',
  )
  return false
}

function checkConfig(file: string, packages: string, guard: JournalPathGuard | undefined) {
  const configDir = wranglerRealpath(dirname(file))
  if (within(packages, configDir)) {
    console.error(`error: ${file}: wrangler config lives under packages/ (sketch SQL apply path)`)
    return { checked: 0, valid: false }
  }
  let dirs: string[]
  try {
    dirs = d1MigrationDirs(file)
  } catch (error) {
    console.error(`error: ${file}: unparseable wrangler config`)
    report(error)
    return { checked: 0, valid: false }
  }
  // The previous parser CLI carried one directory per line. Keep its decisions for multiline values.
  const rawDirs = dirs.flatMap((dir) => dir.split('\n')).filter(Boolean)
  // An omitted path can itself contain a newline; check that literal value as well.
  if (guard) rawDirs.push(...dirs.filter((dir) => dir.includes('\n')))
  let valid = true
  for (const raw of rawDirs) if (!checkDir(file, configDir, raw, packages, guard)) valid = false
  return { checked: rawDirs.length, valid }
}

function checkNoConfigs({ apps, omitted, inheritedCommit }: KitApps): number {
  if (!inheritedCommit) {
    report('no wrangler config found — the scan is blind')
    return 1
  }
  const shipping = inheritedWranglerApps(root, inheritedCommit, apps)
  const nonOmitted = shipping.filter((app) => !omitted.includes(app))
  if (nonOmitted.length) {
    report(
      `no wrangler config found — non-omitted Kit Apps shipping one at the inherited commit: ${nonOmitted.join(', ')}`,
    )
    return 1
  }
  console.log(
    `wrangler-migrations:check: no Wrangler config; every Kit App shipping one is omitted (${shipping.join(', ') || 'none at the inherited commit'})`,
  )
  return 0
}

function main(): number {
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    report(`missing root ${root}`)
    return 1
  }
  if (!statSync(`${root}/packages`, { throwIfNoEntry: false })?.isDirectory()) {
    report(`missing ${root}/packages`)
    return 1
  }
  const packages = wranglerRealpath(`${root}/packages`)
  const kitApps = loadKitApps(root)
  const policy = wranglerOmissionPolicy(root, kitApps.omitted)
  for (const app of policy.omitted)
    console.log(`wrangler-migrations:check: skipped config discovery for omitted Kit App ${app}`)
  const configs = policy.configs()
  if (!configs.length) return checkNoConfigs(kitApps)
  for (const file of configs) {
    if (file.includes('\n')) {
      report(`newline in Wrangler config path: ${JSON.stringify(file)}`)
      return 2
    }
  }
  let checked = 0
  let status = 0
  for (const file of configs) {
    const result = checkConfig(file, packages, policy.guard)
    checked += result.checked
    if (!result.valid) status = 1
  }
  if (status) report('FAIL')
  else
    console.log(
      `check-wrangler-migrations-dir: OK (${configs.length} wrangler files, ${checked} migrations_dir)`,
    )
  return status
}

try {
  process.exitCode = main()
} catch (error) {
  report(error)
  process.exitCode = 1
}
