import { readdirSync } from 'node:fs'

/** Validate compiler output against the real directories that can contain record fragments. */
export function compilerRecords(fail: (message: string, hint?: string) => never) {
  const directories = new Map<string, boolean>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  function inspectDirectory(dir: string): boolean {
    const cached = directories.get(dir)
    if (cached !== undefined) return cached
    let names: Buffer[]
    try {
      names = readdirSync(dir, { encoding: 'buffer' })
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        directories.set(dir, false)
        return false
      }
      fail(`cannot inspect compiler input directory ${JSON.stringify(dir)}`, String(error))
    }
    if (names.some((name) => name.includes(10)))
      fail(`LF in compiler input directory entry: ${JSON.stringify(dir)}`)
    directories.set(dir, true)
    return true
  }
  return function records(bytes: Uint8Array, project: string): Generator<string> {
    let output: string
    try {
      output = decoder.decode(bytes)
    } catch {
      fail(`invalid UTF-8 compiler output for ${project}`)
    }
    return (function* () {
      for (const line of output.split('\n')) {
        if (!line.startsWith('/')) continue
        const dir = line.slice(0, line.lastIndexOf('/')) || '/'
        if (inspectDirectory(dir)) yield line
      }
    })()
  }
}
