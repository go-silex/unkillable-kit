import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'

export type Unit = 'lines' | 'files'
export type Register = Map<string, string | undefined>

export function fail(message: string, code = 1): never {
  console.error(message)
  process.exit(code)
}

export function checkedPath(value: string, variable: string): string {
  if (value.includes('\uFFFD')) fail(`ERROR: ${variable}: ambiguous path encoding`, 2)
  return value
}

export function decodeConfig(bytes: Buffer, source: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    fail(`${source}: non-UTF-8 data`)
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function commandCode(
  result: Pick<SpawnSyncReturns<Buffer>, 'error' | 'status' | 'signal'>,
): number {
  if (result.error) return (result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 127 : 126
  return result.status ?? (result.signal ? 128 + constants.signals[result.signal] : 1)
}

export function requireCommand(
  command: string,
  result: Pick<SpawnSyncReturns<Buffer>, 'error' | 'status' | 'signal'>,
): void {
  const code = commandCode(result)
  if (code) {
    const reason = result.signal ?? (result.error ? errorMessage(result.error) : `exit ${code}`)
    fail(`${command}: ${reason}`, code)
  }
}

export function utf8(bytes: Buffer, source: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error(`${source}: non-UTF-8 data (hex: ${bytes.subarray(0, 128).toString('hex')})`)
  }
}

export function registerText(bytes: Buffer, path: string): string {
  if (bytes.includes(0)) fail(`ERROR: ${path}: NUL in exemption register`)
  return utf8(bytes, path)
}

export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false
}

export function readRegister(path: string): string {
  return isFile(path) ? registerText(readFileSync(path), path) : ''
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
  // Bash `test -gt` accepts C whitespace before the number, but only space/tab after it.
  const parsed = /^[ \t\n\v\f\r]*[+-]?\d+[ \t]*(?![\s\S])/.test(cap) ? BigInt(cap) : undefined
  if (parsed === undefined || parsed > 2n ** 63n - 1n || parsed < -(2n ** 63n)) {
    fail(`${gate}: ${JSON.stringify(cap)}: integer expression expected`)
  }
  return count > Number(parsed)
}

export function enterGitRoot(): void {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    maxBuffer: Infinity,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.signal || result.error) requireCommand('git rev-parse', result)
  // Bash command substitution strips every final newline, which may alias a
  // different directory. Git itself writes only one terminator.
  const root = utf8(result.stdout, 'git worktree path').replace(/\n$/, '')
  if (root.endsWith('\n') || root.includes('\0')) fail('git rev-parse: invalid worktree path')
  if (root) process.chdir(root)
}

// qg.conf is still sourced as Bash: existing Kit checkouts use shell defaults and
// may set non-exported QG_* variables. Use a private file so config output stays
// on stdout/stderr (Bun's spawnSync does not return the contents of extra pipe FDs).
export function qualitySettings(paths: string[], names: string[]): NodeJS.ProcessEnv {
  for (const key of paths) checkedPath(process.env[key] ?? '', key)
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
        ...paths,
        ...names,
      ],
      { encoding: 'utf8', stdio: 'inherit' },
    )
    if (commandCode(result) === 0 && isFile(output))
      text = utf8(readFileSync(output), 'qg.conf settings')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  requireCommand('qg.conf', result)
  if (text === undefined) fail('qg.conf: no settings returned')
  const values = text.split('\0')
  const settings = Object.fromEntries(
    [...paths, ...names].map((name, index) => [name, values[index]]),
  )
  for (const key of paths) checkedPath(settings[key] ?? '', key)
  return settings
}

export function scanRoots(
  settings: NodeJS.ProcessEnv,
  rootVar: string,
  disableVar: string,
  gate: string,
): string[] {
  const roots = expandRoots(settings[rootVar] || 'apps packages')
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

function expandRoots(patterns: string): string[] {
  if (!/[*?[]/.test(patterns)) return patterns.split(/[ \t\n]+/).filter(Boolean)
  // Match the former unquoted `$ROOTS` expansion, including unmatched patterns,
  // literal `./` segments and ordinary (not recursive) `**`.
  const result = spawnSync(
    'bash',
    [
      '-c',
      'shopt -u globstar nullglob failglob dotglob; for root in $1; do printf "%s\\0" "$root"; done',
      'scan-roots',
      patterns,
    ],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: Infinity,
    },
  )
  requireCommand('scan-root glob expansion', result)
  return utf8(result.stdout, 'scan-root glob output').split('\0').filter(Boolean)
}

export function childPath(dir: string, name: string): string {
  return `${dir.endsWith('/') ? dir : `${dir}/`}${name}`
}

// `find` does not follow symlinks, but a trailing slash on a scan root does.
export function treeRoot(root: string): boolean {
  return lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ?? false
}

export function children(dir: string) {
  // Bun ignores `encoding: 'buffer'` when withFileTypes is also set.
  return readdirSync(dir, { encoding: 'buffer' }).map((entry) => utf8(entry, JSON.stringify(dir)))
}

export function isTypeScript(path: string): boolean {
  return path.endsWith('.ts') || path.endsWith('.tsx')
}
