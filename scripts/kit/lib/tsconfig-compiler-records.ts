import { readdirSync } from 'node:fs'

/** Validate compiler output against the real directories that can contain record fragments. */
export function compilerRecords(fail: (message: string, hint?: string) => never) {
  const directories = new Set<string>()
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  function inspectDirectory(dir: string, line: string): void {
    if (directories.has(dir)) return
    let names: Buffer[]
    try {
      names = readdirSync(dir, { encoding: 'buffer' })
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        fail(`compiler listed ${JSON.stringify(line)} but its directory is gone; rerun`)
      fail(`cannot inspect compiler input directory ${JSON.stringify(dir)}`, String(error))
    }
    if (names.some((name) => name.includes(10)))
      fail(`LF in compiler input directory entry: ${JSON.stringify(dir)}`)
    directories.add(dir)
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
        inspectDirectory(dir, line)
        yield line
      }
    })()
  }
}
