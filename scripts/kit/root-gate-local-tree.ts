import { execFileSync, spawnSync } from 'node:child_process'
import { isProductApp, kitAppPrefixes } from './root-gate-enrollment'

const marker = 'config/product/inheritance.json'

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function localHasAppManifestAt(root: string, revision: string, workspace: string): boolean {
  const entry = git(
    root,
    'ls-tree',
    '-rz',
    '--full-tree',
    revision,
    '--',
    `:(literal)${workspace}/package.json`,
  )
  return /^100(?:644|755) blob [0-9a-f]{40}\t/.test(entry)
}

function localKitPin(root: string, revision: string): string | null | undefined {
  const entry = git(root, 'ls-tree', '-rz', '--full-tree', revision, '--', `:(literal)${marker}`)
  if (!entry) return undefined
  if (!/^100(?:644|755) blob [0-9a-f]{40}\t/.test(entry)) return null
  try {
    const pin: unknown = JSON.parse(
      git(root, 'cat-file', 'blob', `${revision}:${marker}`),
    ).upstreamCommit
    const sha = typeof pin === 'string' ? pin.trim().toLowerCase() : ''
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null
  } catch {
    return null
  }
}

function localHasSymlink(root: string, revision: string): boolean {
  const modes = spawnSync(
    'git',
    ['--no-replace-objects', 'ls-tree', '-r', '--full-tree', '--format=%(objectmode)', revision],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  )
  if (modes.error) throw modes.error
  if (modes.status !== 0) throw new Error(`git ls-tree ${revision} failed: ${modes.stderr}`)
  return modes.stdout.split('\n').includes('120000')
}

export function localKeepsFullSelection(root: string, base: string, head: string): boolean {
  const before = localKitPin(root, base)
  const after = localKitPin(root, head)
  const upgraded = before === undefined && after === undefined ? false : !before || before !== after
  return upgraded || localHasSymlink(root, base) || localHasSymlink(root, head)
}

export function exceptionsFile(root: string, head: string): string {
  const zones = JSON.parse(git(root, 'show', `${head}:config/kit/zero-edit-zones.json`))
  const path = zones.exceptions_file
  if (path !== 'config/product/zero-edit-exceptions.json')
    throw new Error('invalid exceptions file')
  const entry = git(root, 'ls-tree', '-z', head, '--', path)
  if (!entry) return path
  if (
    !/^100(?:644|755) blob [0-9a-f]{40}\tconfig\/product\/zero-edit-exceptions\.json\0$/.test(entry)
  )
    throw new Error('invalid exceptions file entry')
  const data = JSON.parse(git(root, 'show', `${head}:${path}`))
  if (data.version !== 1 || !Array.isArray(data.exceptions) || data.exceptions.length)
    throw new Error('zero-edit exceptions present or invalid')
  return path
}

export function headProductApps(root: string, head: string): string[] {
  const kit = kitAppPrefixes(root)
  return git(root, 'ls-tree', '-z', '--name-only', `${head}:apps`)
    .split('\0')
    .filter(Boolean)
    .map((name) => `apps/${name}`)
    .filter(
      (workspace) => isProductApp(workspace, kit) && localHasAppManifestAt(root, head, workspace),
    )
    .sort()
}
