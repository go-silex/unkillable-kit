import { readdirSync } from 'node:fs'

export type CompilerRun = { exitCode: number; stdout: Buffer; stderr: Buffer }
type Compile = (project: string, ...flags: string[]) => Promise<CompilerRun>

/** An effective noCheck, including one inherited through extends, is not typechecking. */
async function checksTypes(compile: Compile, project: string): Promise<boolean> {
  const run = await compile(project, '--showConfig')
  if (run.exitCode !== 0) return false
  try {
    const config: unknown = JSON.parse(run.stdout.toString())
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return false
    const options = (config as Record<string, unknown>).compilerOptions
    if (options === undefined) return true
    if (options === null || typeof options !== 'object' || Array.isArray(options)) return false
    return (options as Record<string, unknown>).noCheck !== true
  } catch {
    return false
  }
}

// `--listFilesOnly` still writes the trace a project config asks for, and projects can share its
// directory. Turn it off so that a listing writes nothing.
const LISTING = '--noEmit --listFilesOnly --pretty false --generateTrace null'.split(' ')

/**
 * List compiler inputs without repeating the separate semantic typecheck. The listings are
 * independent reads, so four run at a time. The root project is always listed; a workspace
 * project that does not check types is absent from the result.
 */
export async function compilerListings(
  compile: Compile,
  rootProject: string,
  workspaceProjects: Iterable<string>,
): Promise<Map<string, CompilerRun>> {
  const listings = new Map<string, CompilerRun>()
  const pending = [rootProject, ...workspaceProjects].values()
  const worker = async () => {
    for (const project of pending) {
      if (project !== rootProject && !(await checksTypes(compile, project))) continue
      listings.set(project, await compile(project, ...LISTING))
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return listings
}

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
