import { readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { CommandRequest, CommandResult } from './node-runner'

export async function resolveWrangler(configDir: string): Promise<string> {
  let dir = resolve(configDir)
  while (true) {
    const root = join(dir, 'node_modules', 'wrangler')
    const manifest = await readManifest(join(root, 'package.json'))
    if (manifest !== undefined) return resolveBin(root, manifest)
    const parent = dirname(dir)
    if (parent === dir) throw new Error('Wrangler package not found')
    dir = parent
  }
}

async function readManifest(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function resolveBin(root: string, manifest: string): Promise<string> {
  const pkg: { bin?: string | { wrangler?: string } } | null = JSON.parse(manifest)
  const bin = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.wrangler
  if (typeof bin !== 'string' || !bin || isAbsolute(bin)) throw new Error('invalid Wrangler bin')
  const path = resolve(root, bin)
  const entry = relative(root, path)
  if (entry === '..' || entry.startsWith(`..${sep}`) || !(await stat(path)).isFile()) {
    throw new Error('invalid Wrangler bin')
  }
  return path
}

export function catalogStatus(bucket: string, status: number, output: string) {
  if (status !== 0) return 'failed'
  const text = stripVTControlCharacters(output)
  if (
    /^Catalog URI:[ \t]+\S+/m.test(text) &&
    /^Warehouse:[ \t]+\S+/m.test(text) &&
    /^Status:[ \t]+\S+/m.test(text)
  ) {
    return 'enabled'
  }
  const disabled = `Basin Catalog is not enabled for bucket '${bucket}'`
  if (text.split(/\r?\n/).some((line) => line === disabled || line.startsWith(`${disabled}. `))) {
    return 'disabled'
  }
  return 'failed'
}

export function wranglerRunner(
  interpreter: string,
  bin: string,
  cwd: string,
  run: (request: CommandRequest) => Promise<CommandResult>,
) {
  return async (args: string[], io?: Pick<CommandRequest, 'input' | 'capture'>) => {
    try {
      return await run({ command: interpreter, args: [bin, ...args], cwd, ...io })
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new Error('Node.js is required to run Wrangler; install Node.js', { cause: error })
      }
      throw error
    }
  }
}
