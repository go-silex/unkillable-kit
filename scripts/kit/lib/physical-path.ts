import { readFileSync, realpathSync, statSync } from 'node:fs'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodePath(bytes: Buffer, context: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new Error(`non-UTF-8 path in ${context}`)
  }
}

export function physicalPath(file: string): string {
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

export function originalEnvPath(name: string): Buffer | undefined {
  const prefix = `${name}=`
  const entry = originalProcFields('/proc/self/environ')?.find((part) => part.startsWith(prefix))
  return entry === undefined ? undefined : Buffer.from(entry.slice(prefix.length), 'latin1')
}

export function validEnvPath(name: string, value: string): boolean {
  return !value.includes('\uFFFD') || originalEnvPath(name)?.equals(Buffer.from(value)) === true
}

export function validArgv(index: number): boolean {
  const value = process.argv[index]
  if (!value?.includes('\uFFFD')) return true
  // Bun strips its own flags; align the script arguments by their offset from
  // the end of argv, excluding the trailing NUL in /proc/self/cmdline.
  const original = originalProcFields('/proc/self/cmdline')?.at(index - process.argv.length - 1)
  return original === Buffer.from(value).toString('latin1')
}

// Preserve Bash's logical `cd` only when PWD names the actual, decodable cwd.
export function logicalCwd(physicalCwd = physicalPath('.')): string {
  const pwd = process.env.PWD
  // A lossy PWD can hide a logical parent different from the physical one.
  if (pwd !== undefined && !validEnvPath('PWD', pwd)) throw new Error('non-UTF-8 path in PWD')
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
