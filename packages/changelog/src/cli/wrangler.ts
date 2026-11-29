import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import * as z from 'zod'
import type { CommandRequest, CommandResult } from './node-runner'

const dependencyMap = z.record(z.string(), z.string()).optional()
const manifestSchema = z.object({
  dependencies: dependencyMap,
  devDependencies: dependencyMap,
  optionalDependencies: dependencyMap,
  bin: z.unknown().optional(),
})
const binSchema = z.union([z.string(), z.object({ wrangler: z.string() })])

export async function resolveWrangler(configDir: string): Promise<string | undefined> {
  const app = await findApp(configDir)
  const workspace = await findWorkspace(app)
  const canonicalWorkspace = await realpath(workspace)
  for (const dir of ancestors(app)) {
    const candidate = join(dir, 'node_modules', 'wrangler')
    if (await exists(candidate)) {
      const root = await realpath(candidate)
      if (!isInside(canonicalWorkspace, root)) {
        throw new Error(`${candidate} resolves outside the workspace`)
      }
      return resolveBin(root)
    }
    if (dir === workspace) break
  }
}

async function findApp(configDir: string): Promise<string> {
  for (const dir of ancestors(resolve(configDir))) {
    const path = join(dir, 'package.json')
    if (!(await exists(path))) continue
    const { dependencies, devDependencies, optionalDependencies } = await readManifest(path)
    const declaresWrangler = [dependencies, devDependencies, optionalDependencies].some(
      (deps) => deps && Object.hasOwn(deps, 'wrangler'),
    )
    if (!declaresWrangler) throw new Error(`${path} does not declare wrangler`)
    return dir
  }
  throw new Error(`No App package.json found for ${configDir}`)
}

async function findWorkspace(app: string): Promise<string> {
  for (const dir of ancestors(app)) {
    if ((await exists(join(dir, 'bun.lock'))) || (await exists(join(dir, 'bun.lockb')))) return dir
  }
  return app
}

function* ancestors(start: string) {
  let dir = start
  while (true) {
    yield dir
    const parent = dirname(dir)
    if (parent === dir) return
    dir = parent
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function readManifest(path: string) {
  const text = await readFile(path, 'utf8')
  try {
    return manifestSchema.parse(JSON.parse(text))
  } catch (error) {
    throw new Error(`Invalid manifest ${path}: ${String(error)}`, { cause: error })
  }
}

async function resolveBin(root: string): Promise<string> {
  const manifestPath = join(root, 'package.json')
  const { bin } = await readManifest(manifestPath)
  const parsed = binSchema.safeParse(bin)
  const entry = typeof parsed.data === 'string' ? parsed.data : parsed.data?.wrangler
  if (!entry || isAbsolute(entry)) {
    throw new Error(`Invalid Wrangler bin in ${manifestPath}`)
  }
  const path = await realpath(resolve(root, entry))
  if (!isInside(root, path)) throw new Error(`Wrangler bin ${entry} resolves outside ${root}`)
  if (!(await stat(path)).isFile()) throw new Error(`Wrangler bin ${path} is not a regular file`)
  return path
}

function isInside(root: string, path: string): boolean {
  const subpath = relative(root, path)
  return !!subpath && subpath !== '..' && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath)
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
