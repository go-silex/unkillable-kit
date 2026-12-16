#!/usr/bin/env bun
/** Wrangler config and D1 journal discovery, including omission-aware path resolution.
 * TOML/JSONC configs include all environments; absent migrations_dir defaults to `migrations`.
 * Unreadable, unparseable or non-string values throw: callers fail closed.
 * CLI: pass a config to list dirs, `--configs <root>` to list configs, or `--resolve <base> <path>`.
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { loadKitApps } from './kit-apps.ts'
import { compareMigrationNames } from './migration-order.ts'

export { compareMigrationNames } from './migration-order.ts'

/** Wrangler config basenames: wrangler.toml|json|jsonc and wrangler.<name>.toml|json|jsonc. */
const WRANGLER_CONFIG = /^wrangler(\.[^/]+)?\.(toml|json|jsonc)$/
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'coverage', '.turbo'])

function utf8(bytes: Buffer, source: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    // Find the first rejected byte only when the whole-buffer decode failed.
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let offset = 0
    try {
      for (; offset < bytes.length; offset++)
        decoder.decode(bytes.subarray(offset, offset + 1), { stream: true })
      decoder.decode()
    } catch {
      throw new Error(`${source}: non-UTF-8 data at byte offset ${offset}`)
    }
    throw new Error(`${source}: non-UTF-8 data`)
  }
}

export function wranglerRealpath(path: string): string {
  return utf8(realpathSync(path, { encoding: 'buffer' }), JSON.stringify(path))
}

/** Sorted config paths; skip dependency/build dirs and exact excluded paths before descent. */
export function wranglerConfigs(
  root: string,
  excluded?: ReadonlySet<string>,
  guard?: JournalPathGuard,
): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const bytes of readdirSync(dir, { encoding: 'buffer' })) {
      const name = utf8(bytes, JSON.stringify(dir))
      const p = join(dir, name)
      if (SKIPPED_DIRS.has(name) || excluded?.has(p)) continue
      const e = lstatSync(p)
      if (e.isDirectory()) walk(p)
      else if ((e.isFile() || (guard && e.isSymbolicLink())) && WRANGLER_CONFIG.test(name))
        out.push(p)
    }
  }
  walk(root)
  out.sort()
  if (guard) {
    const cwd = process.cwd()
    for (const file of out) resolveMissing(cwd, file, guard)
  }
  return out
}

/** ADR-0027 D6: use the inherited tree, not the Product checkout, to justify a zero-config scan. */
export function inheritedWranglerApps(
  root: string,
  commit: string,
  apps: readonly string[],
): string[] {
  // Default `<mode> <type> <object>\t<path>` records: `--format` needs Git 2.36.
  const listing = spawnSync('git', ['ls-tree', '-rz', '--full-tree', commit, '--', 'apps'], {
    cwd: root,
  })
  if (listing.status !== 0) {
    const detail = listing.error?.message || listing.stderr?.toString().trim()
    throw new Error(
      `cannot list Wrangler configs at inherited commit ${commit}${detail ? `: ${detail}` : ''}`,
    )
  }
  const kitApps = new Set(apps)
  const shipping = new Set<string>()
  for (const entry of utf8(listing.stdout, `git ls-tree ${commit}`).split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab < 0 || entry.slice(0, tab).split(' ')[1] !== 'blob') continue
    const [top, app, ...path] = entry.slice(tab + 1).split('/')
    if (top !== 'apps' || !(app && kitApps.has(app)) || shipping.has(app)) continue
    const file = path.pop()
    if (file && WRANGLER_CONFIG.test(file) && !path.some((dir) => SKIPPED_DIRS.has(dir)))
      shipping.add(app)
  }
  return apps.filter((app) => shipping.has(app))
}

export type JournalPathGuard = (path: string, original: string) => void

/** Discovery and path resolution must both stop at an omitted App's root. */
export function wranglerOmissionPolicy(
  root: string,
  omitted: readonly string[] = loadKitApps(root).omitted,
) {
  const appsDir = join(root, 'apps')
  const excluded = new Set(omitted.map((app) => join(appsDir, app)))
  if (!omitted.length)
    return {
      configs: (scanRoot = root) => wranglerConfigs(scanRoot),
      excluded,
      omitted,
      guard: undefined,
    }

  const physicalApps = wranglerRealpath(appsDir)
  const blocked = new Set(omitted.map((app) => join(physicalApps, app)))
  for (const app of omitted) blocked.add(resolve(appsDir, app))

  function guard(path: string, original: string): void {
    for (const prefix of blocked)
      if (path === prefix || path.startsWith(`${prefix}/`))
        throw new Error(
          `refuses a migration journal under omitted Kit App ${basename(prefix)}: ${original}`,
        )
  }
  return {
    configs: (scanRoot = root) => wranglerConfigs(scanRoot, excluded, guard),
    excluded,
    omitted,
    guard,
  }
}

/** Visit configured and legacy App journals without deciding which paths a gate scans. */
export function discoverAppJournals(
  root: string,
  policy: {
    configs: (root?: string) => string[]
    excluded: ReadonlySet<string>
    guard: JournalPathGuard | undefined
  },
  visit: (journal: { config?: string; lexical: string; physical: string; app: boolean }) => void,
  onError: (origin: string, error: unknown, legacy: boolean) => void,
  ignoreResolutionErrors = false,
): void {
  const appsDir = join(root, 'apps')
  const journal = (base: string, path: string, config: string | undefined, app: boolean) => {
    const lexical = resolve(base, path)
    let physical = lexical
    if (policy.guard) {
      try {
        physical = resolveMissing(base, path, policy.guard)
        if (physical !== lexical && path.split('/').includes('..'))
          resolveMissing(root, lexical, policy.guard)
      } catch (error) {
        if (ignoreResolutionErrors) return
        throw error
      }
    }
    visit({ config, lexical, physical, app })
  }
  for (const config of policy.configs(policy.guard ? root : appsDir)) {
    try {
      const app = relative(root, config).startsWith('apps/')
      for (const path of d1MigrationDirs(config)) journal(dirname(config), path, config, app)
    } catch (error) {
      onError(config, error, false)
    }
  }
  for (const app of readdirSync(appsDir)) {
    const dir = join(appsDir, app)
    if (policy.excluded.has(dir)) continue
    try {
      journal(dir, 'migrations', undefined, true)
    } catch (error) {
      onError(join(dir, 'migrations'), error, true)
    }
  }
}

/** Wrangler D1 journals are flat: these are the SQL entries in apply order. */
export function journalSqlNames(dir: string, guard?: JournalPathGuard): string[] {
  if (!(existsSync(dir) && statSync(dir).isDirectory())) return []
  const names = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort(compareMigrationNames)
  if (guard) {
    for (const name of names) {
      const entry = join(dir, name)
      statSync(resolveMissing(dir, entry, guard))
    }
  }
  return names
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

export function d1MigrationDirs(file: string): string[] {
  const text = utf8(readFileSync(file), JSON.stringify(file))
  let data: unknown
  try {
    data = file.endsWith('.toml') ? Bun.TOML.parse(text) : Bun.JSONC.parse(text)
  } catch (e) {
    throw new Error(
      `unparseable ${file}: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`,
    )
  }
  const dirs: string[] = []
  const pushBindingDir = (b: unknown) => {
    if (!isRecord(b)) return
    const v = b.migrations_dir
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) {
      dirs.push('migrations')
      return
    }
    if (typeof v === 'string') {
      if (v.includes('\0') || /[\uD800-\uDFFF]/u.test(v))
        throw new Error(`invalid migrations_dir path in ${file}`)
      dirs.push(v.trim())
      return
    }
    throw new Error(`non-string migrations_dir in ${file}`)
  }
  const bindings = (block: unknown) => {
    if (!(isRecord(block) && Array.isArray(block.d1_databases))) return
    for (const b of block.d1_databases) pushBindingDir(b)
  }
  bindings(data)
  if (isRecord(data) && isRecord(data.env)) {
    for (const block of Object.values(data.env)) bindings(block)
  }
  return dirs
}

function isSymlinkOrMissing(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

// Resolve each component before applying the next `..`: lexical normalization before
// following a symlink can turn a forbidden path into an apparently safe one.
export function resolveMissing(
  base: string,
  input: string,
  checkComponent?: JournalPathGuard,
): string {
  const parts = (isAbsolute(input) ? input : `${base}/${input}`).split('/')
  const resolved: string[] = []
  let links = 0
  while (parts.length > 0) {
    const part = parts.shift()!
    if (!part || part === '.') continue
    if (part === '..') {
      resolved.pop()
      continue
    }
    const candidate = `/${[...resolved, part].join('/')}`
    checkComponent?.(candidate, input)
    if (!isSymlinkOrMissing(candidate)) {
      resolved.push(part)
      continue
    }
    if (++links > 40) throw new Error(`too many symlinks resolving ${input}`)
    const target = utf8(readlinkSync(candidate, { encoding: 'buffer' }), JSON.stringify(candidate))
    if (isAbsolute(target)) resolved.length = 0
    parts.unshift(...target.split('/'))
  }
  return `/${resolved.join('/')}`
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--resolve') {
      console.log(resolveMissing(process.argv[3] ?? '', process.argv[4] ?? ''))
    } else if (process.argv[2] === '--configs') {
      const root = process.argv[3] ?? '.'
      const policy = wranglerOmissionPolicy(root)
      for (const f of policy.configs()) console.log(f)
    } else {
      for (const d of d1MigrationDirs(process.argv[2] ?? '')) console.log(d)
    }
  } catch (e) {
    console.error(`check-wrangler-migrations-dir: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
