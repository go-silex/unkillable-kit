import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

/** Refuse an incomplete checkout before a content scanner can report success. */
export function checkoutGuard(root: string, git: string, env: NodeJS.ProcessEnv) {
  const configEnv = { ...env }
  delete configEnv.GIT_CONFIG
  delete configEnv.GIT_CONFIG_PARAMETERS
  delete configEnv.GIT_CONFIG_COUNT
  const config = spawnSync(git, ['-C', root, 'config', '--bool', '--get', 'core.sparseCheckout'], {
    cwd: root,
    env: configEnv,
    encoding: 'utf8',
  })
  if (config.error || (config.status !== 0 && config.status !== 1) || config.stderr)
    throw new Error(
      `cannot inspect sparse checkout configuration: ${config.error?.message ?? config.stderr.trim()}`,
    )
  const sparse = config.stdout.trim()
  if (
    (config.status === 0 && sparse !== 'true' && sparse !== 'false') ||
    (config.status === 1 && sparse)
  )
    throw new Error('invalid sparse checkout configuration response')
  if (sparse === 'true') throw new Error('sparse checkout is configured; restore the full checkout')
  const submodules = new Set<string>()
  const inspectHead = (record: Buffer) => {
    if (record.toString('ascii', 0, 6) !== '160000') return
    const tab = record.indexOf(9)
    if (tab < 0) throw new Error('malformed tree entry in Git inventory')
    const dir = join(root, record.subarray(tab + 1).toString())
    if (existsSync(join(dir, '.git'))) submodules.add(dir)
  }
  const inspect = (record: Buffer) => {
    const tab = record.indexOf(9)
    if (tab < 0 || tab < 11) throw new Error('malformed index entry in Git inventory')
    const path = record.subarray(tab + 1)
    const tag = String.fromCharCode(record[0])
    if (tag === 'S' || /^[a-z]$/.test(tag))
      throw new Error(
        `skip-worktree or assume-unchanged index entry: ${JSON.stringify(path.toString())}`,
      )
    if (record.toString('ascii', 2, 8) === '160000') {
      const dir = join(root, path.toString())
      if (existsSync(join(dir, '.git'))) submodules.add(dir)
    }
  }
  return { inspect, inspectHead, submodules }
}

/** Apply the same guard to each initialized submodule's own index, recursively. */
export async function inspectSubmodules(
  checkoutRoot: string,
  roots: Set<string>,
  git: string,
  env: NodeJS.ProcessEnv,
  read: (
    root: string,
    env: NodeJS.ProcessEnv,
    guard: ReturnType<typeof checkoutGuard>,
  ) => Promise<unknown>,
) {
  const childEnv = { ...env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'])
    delete childEnv[key]
  const visited = new Set<string>()
  for (const root of roots) {
    try {
      const physical = realpathSync(root)
      if (visited.has(physical)) continue
      visited.add(physical)
      const guard = checkoutGuard(root, git, childEnv)
      await read(root, childEnv, guard)
      for (const child of guard.submodules) roots.add(child)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`submodule ${JSON.stringify(relative(checkoutRoot, root))}: ${message}`)
    }
  }
}

/** Include non-ignored working paths from initialized submodules, not just gitlinks. */
export async function workingPaths(
  root: string,
  git: string,
  env: NodeJS.ProcessEnv,
  list: (root: string, env: NodeJS.ProcessEnv) => string[],
  read: (
    root: string,
    env: NodeJS.ProcessEnv,
    guard: ReturnType<typeof checkoutGuard>,
  ) => Promise<unknown>,
) {
  const paths = list(root, env)
  const guard = checkoutGuard(root, git, env)
  await read(root, env, guard)
  await inspectSubmodules(root, guard.submodules, git, env, async (dir, childEnv, childGuard) => {
    paths.push(...list(dir, childEnv).map((path) => `${relative(root, dir)}/${path}`))
    await read(dir, childEnv, childGuard)
  })
  return paths
}
