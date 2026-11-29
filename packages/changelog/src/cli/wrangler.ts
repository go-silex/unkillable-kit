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
const lockSchema = z.object({
  workspaces: z.record(z.string(), z.record(z.string(), z.unknown())),
})
const binSchema = z.union([z.string(), z.object({ wrangler: z.string() })])

export interface ResolvedWrangler {
  bin: string
  config: string
}

export async function resolveWrangler(
  configPath: string,
  parseLock: (text: string) => unknown,
): Promise<ResolvedWrangler> {
  const config = await realpath(configPath)
  const app = await findApp(dirname(config))
  const modules = join(app, 'node_modules')
  const link = join(modules, 'wrangler')
  const root = await tryRealpath(link)
  if (!root) {
    throw new Error(
      `Wrangler is not installed in ${modules}; run bun install (Bun's isolated linker links each App's dependencies there)`,
    )
  }
  if (!(isInside(app, root) || (await isWorkspaceInstall(app, root, parseLock)))) {
    throw new Error(`${link} resolves to ${root}, outside ${app} and its workspace`)
  }
  return { bin: await resolveBin(root), config }
}

async function tryRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
}

async function findApp(configDir: string): Promise<string> {
  for (const dir of ancestors(configDir)) {
    const path = join(dir, 'package.json')
    if (!(await fileInfo(path))) continue
    const { dependencies, devDependencies, optionalDependencies } = await readManifest(path)
    const declaresWrangler = [dependencies, devDependencies, optionalDependencies].some(
      (deps) => deps && Object.hasOwn(deps, 'wrangler'),
    )
    if (!declaresWrangler) throw new Error(`${path} does not declare wrangler`)
    return dir
  }
  throw new Error(`No App package.json found for ${configDir}`)
}

async function isWorkspaceInstall(
  app: string,
  packageRoot: string,
  parseLock: (text: string) => unknown,
): Promise<boolean> {
  const parent = dirname(app)
  if (parent === app) return false
  for (const dir of ancestors(parent)) {
    const path = join(dir, 'bun.lock')
    if (!(await fileInfo(path))?.isFile()) continue
    if (!isInside(join(dir, 'node_modules'), packageRoot)) return false
    return isWorkspaceMember(dir, app, await readLockWorkspaces(path, parseLock))
  }
  return false
}

async function isWorkspaceMember(dir: string, app: string, workspaces: Record<string, unknown>) {
  const appPath = relative(dir, app).split(sep).join('/')
  if (Object.hasOwn(workspaces, appPath)) return true
  for (const key of Object.keys(workspaces)) {
    if (!key) continue
    const member = await realpath(join(dir, key)).catch(() => undefined)
    if (member === app) return true
  }
  return false
}

async function readLockWorkspaces(path: string, parseLock: (text: string) => unknown) {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`Cannot read workspace lockfile ${path}: ${String(error)}`, { cause: error })
  }
  try {
    return lockSchema.parse(parseLock(text)).workspaces
  } catch (error) {
    throw new Error(`Invalid workspace lockfile ${path}: ${String(error)}`, { cause: error })
  }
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

async function fileInfo(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw new Error(`Cannot inspect ${path}: ${String(error)}`, { cause: error })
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
