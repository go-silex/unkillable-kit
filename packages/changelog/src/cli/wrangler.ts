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
  const local = await installedWrangler(app)
  if (local && isInside(app, local)) return { bin: await resolveBin(local), config }

  // Bun's install record, not the manifest patterns, determines which App owns a hoisted binary.
  const workspace = await findWorkspace(app, parseLock)
  const root = local ?? (workspace && (await installedWrangler(workspace)))
  if (root) {
    if (!isInside(workspace ?? app, root)) {
      throw new Error(`${root} resolves outside the workspace`)
    }
    return { bin: await resolveBin(root), config }
  }
  if (!workspace) {
    throw new Error(
      `Wrangler is not installed in ${join(app, 'node_modules')} and no ancestor has a regular bun.lock; run bun install`,
    )
  }
  throw new Error(
    `Wrangler is not installed in ${join(app, 'node_modules')} or ${join(workspace, 'node_modules')}; run bun install`,
  )
}

async function installedWrangler(dir: string): Promise<string | undefined> {
  const candidate = join(dir, 'node_modules', 'wrangler')
  if (await fileInfo(candidate)) return realpath(candidate)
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

async function findWorkspace(app: string, parseLock: (text: string) => unknown) {
  const parent = dirname(app)
  if (parent === app) return
  for (const dir of ancestors(parent)) {
    const path = join(dir, 'bun.lock')
    if (!(await fileInfo(path))?.isFile()) continue
    const workspaces = await readLockWorkspaces(path, parseLock)
    const appPath = relative(dir, app).split(sep).join('/')
    if (Object.hasOwn(workspaces, appPath)) return dir
    throw new Error(
      `Bun did not install this App as a workspace member: ${appPath} is not listed in ${path}`,
    )
  }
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
