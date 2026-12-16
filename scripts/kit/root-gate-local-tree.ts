import { execFileSync } from 'node:child_process'
import { hasAppManifestAt } from './root-gate-ci-context'
import { isProductApp, kitAppPrefixes } from './root-gate-enrollment'

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function exceptionsFile(root: string, head: string): string {
  const zones = JSON.parse(git(root, 'show', `${head}:config/kit/zero-edit-zones.json`))
  const path = zones.exceptions_file
  if (path !== 'config/product/zero-edit-exceptions.json')
    throw new Error('invalid exceptions file')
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
    .filter((workspace) => isProductApp(workspace, kit) && hasAppManifestAt(root, head, workspace))
    .sort()
}
