import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import * as z from 'zod'
import type { CommandRequest, CommandResult } from './node-runner'

const dependencyMap = z.record(z.string(), z.string()).optional()
const manifestSchema = z.object({
  dependencies: dependencyMap,
  devDependencies: dependencyMap,
  optionalDependencies: dependencyMap,
  bin: z.unknown().optional(),
  workspaces: z
    .union([z.array(z.string()), z.object({ packages: z.array(z.string()) })])
    .optional(),
})
const binSchema = z.union([z.string(), z.object({ wrangler: z.string() })])

export async function resolveWrangler(configDir: string): Promise<string | undefined> {
  const app = await findApp(await realpath(configDir))
  const workspace = await findWorkspace(app)
  for (const dir of workspace ? [app, workspace] : [app]) {
    const candidate = join(dir, 'node_modules', 'wrangler')
    if (await exists(candidate)) {
      const root = await realpath(candidate)
      if (!isInside(workspace ?? app, root)) {
        throw new Error(`${candidate} resolves outside the workspace`)
      }
      return resolveBin(root)
    }
  }
}

async function findApp(configDir: string): Promise<string> {
  for (const dir of ancestors(configDir)) {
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

async function findWorkspace(app: string): Promise<string | undefined> {
  if (dirname(app) === app) return
  for (const dir of ancestors(dirname(app))) {
    const path = join(dir, 'package.json')
    if (!(await exists(path))) continue
    const { workspaces } = await readManifest(path)
    if (!workspaces) continue
    const patterns = Array.isArray(workspaces) ? workspaces : workspaces.packages
    const appPath = relative(dir, app).split(sep).join('/')
    if (matchesWorkspace(appPath, patterns)) return dir
    // An outer workspace cannot claim an App excluded by the nearest workspace.
    return
  }
}

function matchesWorkspace(appPath: string, patterns: string[]): boolean {
  let included = false
  for (const pattern of patterns) {
    const excludes = pattern.startsWith('!')
    const glob = (excludes ? pattern.slice(1) : pattern).replace(/^\.\/|\/$/g, '')
    if (!posix.matchesGlob(appPath, glob)) continue
    if (excludes) return false
    included = true
  }
  return included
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
