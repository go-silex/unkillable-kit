import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  globSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

export type Unit = 'lines' | 'files'
export type Register = Map<string, string | undefined>

export function fail(message: string, code = 1): never {
  console.error(message)
  process.exit(code)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function commandCode(result: SpawnSyncReturns<string>): number {
  if (result.error) return (result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126
  return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1)
}

export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
}

export function readRegister(path: string): string {
  return isFile(path) ? readFileSync(path, 'utf8') : ''
}

// POSIX awk's default FS splits on spaces and tabs, not arbitrary Unicode whitespace.
export function fields(line: string): string[] {
  return line.match(/[^ \t]+/g) ?? []
}

export function isComment(line: string): boolean {
  return /^[ \t\v\f\r]*#/.test(line)
}

export function hasSpacedPath(text: string): boolean {
  return text.split('\n').some((line) => {
    if (isComment(line)) return false
    const record = fields(line)
    return record.length > 2 && !record[1].startsWith('#')
  })
}

export function capOf(line: string, unit: Unit): string | undefined {
  return (unit === 'lines' ? /# *([0-9]+) *lines/ : /# *([0-9]+) *files/).exec(line)?.[1]
}

export function exemptions(text: string, unit: Unit): Register {
  const result: Register = new Map()
  for (const line of text.split('\n')) {
    const path = fields(line)[0]
    if (path && !result.has(path)) result.set(path, capOf(line, unit))
  }
  return result
}

export function exceeds(count: number, cap: string, gate: string): boolean {
  const parsed = /^[ \t\n]*[+-]?\d+[ \t\n]*$/.test(cap) ? BigInt(cap) : undefined
  if (parsed === undefined || parsed > 2n ** 63n - 1n || parsed < -(2n ** 63n)) {
    console.error(`${gate}: ${cap}: integer expression expected`)
    return false
  }
  return count > Number(parsed)
}

export function enterGitRoot(): void {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error) console.error(`git: ${errorMessage(result.error)}`)
  const root = (result.stdout ?? '').replace(/\n+$/, '')
  // Bash's `cd ""` is a no-op when git did not find a worktree.
  if (root) process.chdir(root)
}

// qg.conf is still sourced as Bash: existing Kit checkouts use shell defaults and
// may set non-exported QG_* variables. Use a private file so config output stays
// on stdout/stderr (Bun's spawnSync does not return the contents of extra pipe FDs).
export function qualitySettings(names: string[]): NodeJS.ProcessEnv {
  if (!isFile('config/kit/qg.conf')) return process.env
  const tmp = mkdtempSync(join(tmpdir(), 'kit-qg-settings-'))
  const output = join(tmp, 'values')
  let result: SpawnSyncReturns<string>
  let text: string | undefined
  try {
    result = spawnSync(
      'bash',
      [
        '-eu',
        '-o',
        'pipefail',
        '-c',
        `
      _kit_qg_settings_file=$1
      shift
      . config/kit/qg.conf
      for key in "$@"; do
        printf '%s\\0' "\${!key-}"
      done >"$_kit_qg_settings_file"
    `,
        'qg.conf',
        output,
        ...names,
      ],
      { encoding: 'utf8', stdio: 'inherit' },
    )
    if (isFile(output)) text = readFileSync(output, 'utf8')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  if (result.error) fail(`qg.conf: ${errorMessage(result.error)}`, commandCode(result))
  const code = commandCode(result)
  if (code || text === undefined) process.exit(code)
  const values = text.split('\0')
  return Object.fromEntries(names.map((name, index) => [name, values[index]]))
}

export function scanRoots(
  settings: NodeJS.ProcessEnv,
  rootVar: string,
  disableVar: string,
  gate: string,
): string[] {
  const roots = (settings[rootVar] || 'apps packages')
    .split(/[ \t\n]+/)
    .filter(Boolean)
    .flatMap((root) => {
      if (!/[*?[]/.test(root)) return [root]
      const matches = globSync(root).sort()
      return matches.length ? matches : [root]
    })
  for (const root of roots) {
    if (/^(1|true|yes)$/i.test(settings[disableVar] ?? '')) process.exit(0)
    if (!isDirectory(root)) {
      console.error(
        `ERROR: ${gate}: expected directory '${root}' not found under ${process.cwd()} (from $${rootVar}).`,
      )
      fail(
        `A missing target is not a pass. Set $${rootVar} to an existing directory, or set ${disableVar}=1 (also accepts true or yes) to declare this repository out of scope.`,
      )
    }
  }
  return roots
}

export function childPath(dir: string, name: string): string {
  return `${dir.endsWith('/') ? dir : `${dir}/`}${name}`
}

// `find` does not follow symlinks, but a trailing slash on a scan root does.
export function treeRoot(root: string): boolean {
  return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ?? false
}

export function children(dir: string) {
  return readdirSync(dir, { withFileTypes: true })
}

export function isTypeScript(path: string): boolean {
  return path.endsWith('.ts') || path.endsWith('.tsx')
}
