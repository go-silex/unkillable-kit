import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodePath(bytes: Buffer, context: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new Error(`non-UTF-8 path in ${context}`)
  }
}

export function physicalPath(file: string): string {
  if (process.platform === 'linux' && /(?:^|\/)\.\.(?:\/|$)/.test(file)) {
    // Bun's realpath normalizes .. before following symlinks. O_PATH opens
    // the kernel-selected entry without requiring read access to it.
    const fd = openSync(file, 0x200000)
    try {
      return decodePath(readlinkSync(`/proc/self/fd/${fd}`, { encoding: 'buffer' }), file)
    } finally {
      closeSync(fd)
    }
  }
  // The byte result distinguishes a literal U+FFFD name from malformed UTF-8.
  return decodePath(realpathSync(file, { encoding: 'buffer' }), file)
}

// Bun exposes argv and env as strings. Check the original bytes when a
// replacement character could be either literal or the result of lossy decoding.
function originalProcFields(path: string): string[] | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    return readFileSync(path).toString('latin1').split('\0')
  } catch {
    return undefined
  }
}

function originalEnvPath(name: string): Buffer | undefined {
  const prefix = `${name}=`
  const entry = originalProcFields('/proc/self/environ')?.find((part) => part.startsWith(prefix))
  return entry === undefined ? undefined : Buffer.from(entry.slice(prefix.length), 'latin1')
}

export function validEnvPath(name: string, value: string): boolean {
  return matchesOriginalEnvValue(name, value)
}

function matchesOriginalEnvValue(name: string, value: string): boolean {
  return !value.includes('\uFFFD') || originalEnvPath(name)?.equals(Buffer.from(value)) === true
}

export function checkedEnvPath(
  name: string,
  value: string | undefined,
  onInvalid?: (message: string) => never,
): string | undefined {
  if (value !== undefined && !matchesOriginalEnvValue(name, value)) {
    const message = `non-UTF-8 path in ${name}`
    if (onInvalid) onInvalid(message)
    throw new Error(message)
  }
  return value
}

export function assertChildPath(): void {
  // Even an absolute executable can resolve tools via its inherited PATH.
  checkedEnvPath('PATH', process.env.PATH)
}

export function assertGitEnv(): void {
  // Git consumes the whole GIT_* family; validate it without selecting individual overrides.
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('GIT_') && value !== undefined && !matchesOriginalEnvValue(name, value)) {
      throw new Error(`non-UTF-8 path in ${name}`)
    }
  }
}

function pathEntries(): (string | Buffer)[] {
  // Match the shell default only for an unset PATH; an empty entry means cwd.
  const path = process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
  if (!path.includes('\uFFFD')) return path.split(':')
  const original = originalEnvPath('PATH')
  if (!original || original.toString('utf8') !== path)
    throw new Error('cannot recover original PATH bytes')
  return original
    .toString('latin1')
    .split(':')
    .map((entry, index) => {
      const bytes = Buffer.from(entry, 'latin1')
      try {
        return decodePath(bytes, `PATH entry ${index + 1}`)
      } catch {
        return bytes
      }
    })
}

function inspectCandidate(candidate: string | Buffer, name: string, index: number) {
  let file = false
  try {
    file = statSync(candidate).isFile()
    if (!file) return
    accessSync(candidate, constants.X_OK)
    return 'executable'
  } catch (error) {
    if (typeof candidate === 'string') return file ? 'denied' : undefined
    const { code } = error as NodeJS.ErrnoException
    if (file && code === 'EACCES') return 'denied'
    if (!file && (code === 'ENOENT' || code === 'ENOTDIR')) return
    throw new Error(`cannot inspect non-UTF-8 PATH entry ${index + 1} for ${name}: ${code}`)
  }
}

function toolCandidate(entry: string | Buffer, name: string, prefix: string): string | Buffer {
  if (typeof entry === 'string') {
    if (!entry) return `${prefix}${name}`
    return `${entry.startsWith('/') ? '' : prefix}${entry}/${name}`
  }
  const relativePrefix = entry[0] === 0x2f ? '' : Buffer.from(prefix).toString('latin1')
  return Buffer.from(`${relativePrefix}${entry.toString('latin1')}/${name}`, 'latin1')
}

export function resolveTool(name: string, cwd = physicalPath('.')): string | undefined {
  // Do not collapse ..: its parent is determined after the kernel follows symlinks.
  const directory = cwd.startsWith('/') ? cwd : `${physicalPath('.')}/${cwd}`
  const prefix = directory.endsWith('/') ? directory : `${directory}/`
  let denied: string | Buffer | undefined
  for (const [index, entry] of pathEntries().entries()) {
    const candidate = toolCandidate(entry, name, prefix)
    const state = inspectCandidate(candidate, name, index)
    // Prefer a later executable, but never turn an existing denied candidate into a fallback.
    if (state === 'denied') denied ??= candidate
    if (state !== 'executable') continue
    if (typeof candidate !== 'string')
      throw new Error(`cannot launch ${name} from a non-UTF-8 PATH element (${index + 1})`)
    physicalPath(candidate)
    return candidate
  }
  if (Buffer.isBuffer(denied))
    throw new Error(`non-UTF-8 PATH contains a non-executable ${name}: EACCES`)
  if (denied !== undefined) physicalPath(denied)
  return denied
}

function originalArgv(index: number): string | undefined {
  // Bun strips its own flags; align the script arguments by their offset from
  // the end of argv, excluding the trailing NUL in /proc/self/cmdline.
  return originalProcFields('/proc/self/cmdline')?.at(index - process.argv.length - 1)
}

export function validArgv(index: number): boolean {
  const value = process.argv[index]
  return !value?.includes('\uFFFD') || originalArgv(index) === Buffer.from(value).toString('latin1')
}

export function assertEntryPath(): void {
  // Bun can load the U+FFFD sibling of a byte path, even through a UTF-8 symlink.
  if (!process.argv[1]?.includes('\uFFFD')) return
  const original = originalArgv(1)
  if (!original) throw new Error('non-UTF-8 path in script path')
  physicalPath(decodePath(Buffer.from(original, 'latin1'), 'script path'))
}

// Preserve Bash's logical `cd` only when PWD names the actual, decodable cwd.
function logicalCwd(physicalCwd = physicalPath('.')): string {
  const pwd = checkedEnvPath('PWD', process.env.PWD)
  if (!pwd?.startsWith('/') || pwd === physicalCwd) return physicalCwd
  let logical: ReturnType<typeof statSync>
  try {
    logical = statSync(pwd, { bigint: true })
  } catch {
    return physicalCwd
  }
  const cwd = statSync('.', { bigint: true })
  return logical.dev === cwd.dev && logical.ino === cwd.ino ? pwd : physicalCwd
}

const parentComponent = /(?:^|\/)\.\.(?:\/|$)/

function assertUnambiguousCdOperand(path: string): void {
  // Bash treats "-" as OLDPWD and leading hyphens as cd options, not directory names.
  if (path.startsWith('-')) {
    throw new Error(`ambiguous operand ${path}; use ./${path} or an absolute path`)
  }
  if (process.env.CDPATH && !isAbsolute(path) && !/^\.{1,2}(?:\/|$)/.test(path)) {
    throw new Error(`ambiguous under CDPATH: ${path}; use ./${path} or an absolute path`)
  }
}

function usesPhysicalCd(): boolean {
  return process.env.SHELLOPTS?.split(':').includes('physical') ?? false
}

export function assertLogicalOperand(path: string, physicalCwd?: string): void {
  assertUnambiguousCdOperand(path)
  if (!usesPhysicalCd()) return
  if (parentComponent.test(path) || (!isAbsolute(path) && hasLogicalCwd(physicalCwd))) {
    throw new Error('ambiguous under SHELLOPTS=physical; use an absolute path without ..')
  }
}

function hasLogicalCwd(physicalCwd = physicalPath('.')): boolean {
  return logicalCwd(physicalCwd) !== physicalCwd
}

export function resolveLogicalPath(path: string, physicalCwd?: string): string {
  assertLogicalOperand(path, physicalCwd)
  const absolute = isAbsolute(path) ? path : `${logicalCwd(physicalCwd)}/${path}`
  if (!parentComponent.test(absolute)) return resolve(absolute)

  // Bash's logical cd requires a directory before each `..` it removes.
  let prefix = ''
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue
    if (part !== '..') {
      prefix += `/${part}`
      continue
    }
    if (!prefix) continue
    if (!statSync(prefix).isDirectory()) throw new Error(`not a directory: ${prefix}`)
    prefix = prefix.slice(0, prefix.lastIndexOf('/'))
  }
  return prefix || '/'
}

export function defaultLogicalRoot(moduleDir: string): string {
  const moduleRoot = resolve(moduleDir, '../..')
  if (process.platform !== 'linux') return moduleRoot

  // Bun can canonicalize the entry before exposing it through argv or import.meta.
  const original = originalArgv(1)
  if (!original) throw new Error('cannot recover original script path')
  const entry = decodePath(Buffer.from(original, 'latin1'), 'script path')
  const entryDir = dirname(entry)
  const rootOperand = `${entryDir}/../..`
  let entryRoot: string
  if (usesPhysicalCd()) {
    // The internally constructed operand is not an ambiguous caller override.
    assertUnambiguousCdOperand(rootOperand)
    entryRoot = resolve(physicalPath(entryDir), '../..')
  } else {
    entryRoot = resolveLogicalPath(rootOperand)
  }
  if (entryRoot !== moduleRoot && physicalPath(entryRoot) !== physicalPath(moduleRoot)) {
    throw new Error(
      `default root differs from the script entry root: ${entryRoot} (expected ${moduleRoot})`,
    )
  }
  return moduleRoot
}
