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

export function validEnvPath(name: string, value: string): boolean {
  if (!value.includes('\uFFFD')) return true
  if (process.platform !== 'linux') return false
  const prefix = `${name}=`
  const entry = readFileSync('/proc/self/environ')
    .toString('latin1')
    .split('\0')
    .find((part) => part.startsWith(prefix))
  return (
    entry !== undefined &&
    Buffer.from(entry.slice(prefix.length), 'latin1').equals(Buffer.from(value))
  )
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
