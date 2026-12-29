import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { kitAppPrefixes } from './root-gate-enrollment'

/**
 * The Bun flags of a gate launch: Bun loads no cwd `.env` and reads the empty gates config
 * instead of the tree's `bunfig.toml`, so neither file can set a variable, run a preload or
 * change how a script runs. The runner and its dispatch of each task use them, because every task
 * inherits their environment: otherwise either file could re-point a gate scanner through its
 * `*_ROOT` override (go-silex/unkillable-kit#242).
 */
export const gateFlags = ['--no-env-file', '--config=config/kit/bunfig.gates.toml']

/** The launch every lane recipe (`validate:full`, `validate:tooling`) starts with. */
export const rootGateLaunch = `bun ${gateFlags.join(' ')} run scripts/kit/root-gate.ts`

export const scannerEnvOverrides = [
  // Debt settings must not downgrade suppressions or disable or defer expiry checks.
  'DEBT_UNTAGGED_MODE',
  'DEBT_EXPIRY_MODE',
  'DEBT_EXPIRY_MONTHS',
  // Extraction and zero-edit must enforce the checkout's rules, not invoker policy.
  'EXTRACT_ORPHAN_FAIL',
  'EXTRACT_MODE',
  'EXTRACT_HARNESS_SENTINEL',
  'ZERO_EDIT_ZONES_FILE',
  'ZERO_EDIT_MODE',
  'ZERO_EDIT_HARNESS_SENTINEL',
  // Search config can change which protected paths the banlist inspects.
  'RIPGREP_CONFIG_PATH',
  // A staged file list is internal scratch state, never an inherited cleanup target.
  'STAGED_NUL',
  // Check this checkout and its history; keep GIT_INDEX_FILE and GIT_CONFIG_*.
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const

export function isRootEnvName(name: string): boolean {
  return name === 'ROOT' || name.endsWith('_ROOT')
}

export function isQualityGateEnvName(name: string): boolean {
  return name.startsWith('QG_')
}

/**
 * The environment of a task. Bun reads `BUN_OPTIONS` in every runtime, so `--no-env-file` there
 * keeps a cwd `.env` out of every Bun runtime that the task starts with its inherited environment,
 * whatever the launch. `ROOT_GATE_INVOKER_BUN_OPTIONS` keeps the invoker's own value, for a script
 * that must resolve something exactly as the invoker's own Bun would (`check-lock-ranges.ts`).
 */
export function gateEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const invoker = env.ROOT_GATE_INVOKER_BUN_OPTIONS ?? env.BUN_OPTIONS ?? ''
  const taskEnv: NodeJS.ProcessEnv = {
    ...env,
    ROOT_GATE_INVOKER_BUN_OPTIONS: invoker,
    BUN_OPTIONS: [invoker, '--no-env-file'].filter(Boolean).join(' '),
  }
  for (const name of Object.keys(taskEnv)) {
    // Quality gate recipes and checkout config set their own modes, caps and exemptions.
    if (isRootEnvName(name) || isQualityGateEnvName(name)) delete taskEnv[name]
  }
  for (const name of scannerEnvOverrides) delete taskEnv[name]
  // A stale deployment identity must not override local checkout discovery.
  if (env.GITHUB_ACTIONS !== 'true') delete taskEnv.GITHUB_REPOSITORY
  return taskEnv
}

/**
 * The `[install]` settings the root `bunfig.toml` may carry: the Kit's release-age policy. Bun
 * reads other `[install]` settings outside `bun install` (`auto`, `prefer`, `logLevel`) or runs
 * code with them (`security.scanner`). A Kit change that needs another key adds it here.
 */
const installPolicy = ['minimumReleaseAge', 'minimumReleaseAgeExcludes']

/**
 * Why the runner refuses a `bunfig.toml` of the tree at `root`, if it does: the root one, then the
 * one of a Kit-owned workspace. The runner refuses such a file before any task runs.
 */
export function bunfigRefusal(root: string): string | undefined {
  return rootBunfigRefusal(root) ?? workspaceBunfigRefusal(root)
}

/**
 * The root `bunfig.toml` may set install policy only. Bun applies its other sections (`preload`,
 * `define`, `[run]`, `[test]`…) to every Bun launch in the tree that does not use the gates
 * config, and the gate flags cannot reach the launch that starts the runner.
 */
function rootBunfigRefusal(root: string): string | undefined {
  const path = join(root, 'bunfig.toml')
  if (!existsSync(path)) return undefined
  let config: Record<string, unknown>
  try {
    config = Bun.TOML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    return 'root bunfig.toml cannot be read as TOML'
  }
  const { install = {}, ...sections } = config
  const extra = Object.keys(sections)
  // A table parses to a plain object; an array or a date value does not.
  if (Object.prototype.toString.call(install) !== '[object Object]') extra.push('install')
  else
    for (const key of Object.keys(install as object))
      if (!installPolicy.includes(key)) extra.push(`install.${key}`)
  if (extra.length === 0) return undefined
  return `root bunfig.toml may set only [install] ${installPolicy.join(', ')}; found: ${extra.join(', ')}`
}

/**
 * A Kit-owned workspace carries no `bunfig.toml`. Bun reads the one of the directory where it
 * starts, and turbo and `bun run --filter` start a workspace task there
 * (go-silex/unkillable-kit#259). Every directory that a `workspaces` entry matches, with or
 * without a `package.json`, is Kit-owned unless it is a Product app. A `workspaces` entry that is
 * not a plain path (no `.` or `..` segment) or `<path>/*` cannot be listed, so it is refused, and
 * so is a second top-level `workspaces` key, however spelled: Bun reads the first and
 * `JSON.parse` the last.
 */
function workspaceBunfigRefusal(root: string): string | undefined {
  const text = readFileSync(join(root, 'package.json'), 'utf8')
  const workspaces: unknown = JSON.parse(text)?.workspaces ?? []
  if (topLevelKeys(text).filter((key) => key === 'workspaces').length > 1)
    return 'root package.json has more than one workspaces key'
  if (!Array.isArray(workspaces)) return 'root package.json workspaces cannot be listed'
  const found: string[] = []
  for (const entry of workspaces) {
    const dirs = workspaceDirs(root, entry)
    if (!dirs) return `root package.json workspaces entry ${JSON.stringify(entry)} cannot be listed`
    found.push(...dirs.filter((dir) => existsSync(join(root, dir, 'bunfig.toml'))))
  }
  const kit = found.filter((dir) => !productApp(root, dir)).map((dir) => `${dir}/bunfig.toml`)
  if (kit.length === 0) return undefined
  return `a Kit-owned workspace may not carry bunfig.toml: ${kit.join(', ')}`
}

/**
 * Whether `dir` is a Product app: a direct child of `apps/` outside the zero-edit protected
 * prefixes, with no symlink on its path. turbo keeps a symlink's name but starts the task in its
 * target, which may be Kit-owned.
 */
function productApp(root: string, dir: string): boolean {
  if (!/^apps\/[^/]+$/.test(dir) || kitAppPrefixes(root).has(`${dir}/`)) return false
  return realpathSync(join(root, dir)) === join(realpathSync(root), dir)
}

/** The directories of one `workspaces` entry: a path, or the children of `<path>/*`. */
function workspaceDirs(root: string, entry: unknown): string[] | undefined {
  if (typeof entry !== 'string' || !/^[\w@.-]+(\/[\w@.-]+)*(\/\*)?$/.test(entry)) return undefined
  if (entry.split('/').some((segment) => segment === '.' || segment === '..')) return undefined
  if (!entry.endsWith('/*')) return [entry]
  const base = entry.slice(0, -2)
  if (!existsSync(join(root, base))) return []
  return readdirSync(join(root, base)).map((name) => `${base}/${name}`)
}

/** The decoded top-level keys of a valid JSON object text, duplicates included. */
function topLevelKeys(text: string): string[] {
  const keys: string[] = []
  const nesting: Record<string, number> = { '{': 1, '[': 1, '}': -1, ']': -1 }
  const colon = /\s*:/y
  let depth = 0
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== '"') {
      depth += nesting[text[at]] ?? 0
      continue
    }
    const end = stringEnd(text, at)
    colon.lastIndex = end + 1
    if (depth === 1 && colon.test(text)) keys.push(JSON.parse(text.slice(at, end + 1)))
    at = end
  }
  return keys
}

/** The index of the quote that closes the JSON string opening at `start`. */
function stringEnd(text: string, start: number): number {
  let end = start + 1
  while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1
  return end
}

/** The tasks of a lane recipe: the words after the runner script, whatever launch precedes it. */
export function recipeTasks(source: string): string[] {
  const words = source.split(' ')
  const runner = words.indexOf('scripts/kit/root-gate.ts')
  return runner === -1 ? [] : words.slice(runner + 1)
}

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

// Only the Kit tooling recipe loads and hashes its packing policy.
export const toolingEntry = 'root-gate-tooling-scope.ts'
const toolingRunnerInputs = ['lib/tooling-shards.ts', 'root-gate-tooling.ts', toolingEntry]

function runnerHash(tooling: boolean): string {
  const files = [
    ...(tooling ? toolingRunnerInputs : []),
    'root-gate.ts',
    'check-lock-provenance.ts',
    'check-release-age-excludes.ts',
    'lib/jsonc-strict.ts',
    'lib/kit-apps.ts',
    'lib/root-gate-receipt.ts',
    'lib/workflow-log.ts',
    'lib/checkout-ls-files.ts',
    'lib/checkout-integrity.ts',
    'resolve-tree-identity.ts',
    ...readdirSync(join(import.meta.dirname, 'lock-provenance'))
      .filter((name) => name.endsWith('.ts'))
      .sort()
      .map((name) => `lock-provenance/${name}`),
    ...readdirSync(import.meta.dirname)
      .filter(
        (name) =>
          /^root-gate-.*\.ts$/.test(name) &&
          !name.endsWith('.test.ts') &&
          !toolingRunnerInputs.includes(name),
      )
      .sort(),
  ]
  return hash(
    files
      .map((name) => `${name}\0${hash(readFileSync(join(import.meta.dirname, name)))}`)
      .join('\n'),
  )
}

export function recipe(root: string, args: string[], contractTasks: readonly string[]) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts?: Record<string, unknown>
  }
  const scripts = manifest.scripts ?? {}
  const candidates = ['validate:full', 'validate:tooling'].flatMap((name) => {
    const source = scripts[name]
    if (typeof source !== 'string') return []
    const tasks = recipeTasks(source)
    return tasks.length > 0 && tasks.every((task, index) => task === args[index])
      ? [{ name, source, tasks }]
      : []
  })
  if (candidates.length !== 1) throw new Error('arguments differ from canonical recipe')
  const { name, source, tasks } = candidates[0]
  if (
    source !== `${rootGateLaunch} ${tasks.join(' ')}` ||
    !tasks.every((task) => /^[A-Za-z0-9_:-]+$/.test(task))
  )
    throw new Error(`malformed canonical recipe: ${name} must be "${rootGateLaunch} <task>..."`)
  if (
    new Set(tasks).size !== tasks.length ||
    tasks.filter((task) => task === 'test:coverage').length !==
      (name === 'validate:full' ? 1 : 0) ||
    tasks.includes('validate:full') ||
    tasks.includes('validate:tooling')
  )
    throw new Error('duplicate tasks or invalid coverage')
  for (const task of tasks)
    if (typeof scripts[task] !== 'string' || !scripts[task])
      throw new Error(`missing script: ${task}`)
  if (name === 'validate:tooling') {
    const dropped = contractTasks.filter((task) => !tasks.includes(task))
    if (dropped.length)
      throw new Error(
        `validate:tooling must run every Product contract task; missing: ${dropped.join(', ')}`,
      )
  }
  return {
    name,
    tasks,
    scripts,
    recipeHash: hash(source),
    runnerHash: runnerHash(name === 'validate:tooling'),
  }
}

export function contractRecipeHash(current: ReturnType<typeof recipe>, tasks: string[]) {
  const commands = tasks.map((task) => {
    const command = current.scripts[task]
    if (typeof command !== 'string' || !command.trim()) throw new Error(`missing script: ${task}`)
    return [task, command]
  })
  return hash(JSON.stringify([current.recipeHash, commands]))
}
