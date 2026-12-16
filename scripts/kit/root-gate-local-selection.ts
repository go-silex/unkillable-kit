import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  committedPaths,
  hasAppManifestAt,
  keepsFullSelection,
  productOwnedPath,
} from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function ancestry(root: string, ancestor: string, descendant: string): number | null {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: root,
    stdio: 'ignore',
  }).status
}

function pushRecords(updates: string) {
  return updates
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const fields = line.trim().split(/\s+/)
      if (fields.length < 4) throw new Error('invalid push update')
      const old = fields.at(-1)!
      if (!/^[0-9a-f]{40}$/.test(old)) throw new Error('invalid remote old SHA')
      return { destination: fields.at(-2), old }
    })
}

function trunkBases(root: string, main: string, staging: string): string[] {
  if (main === staging) return [main]
  const mainBeforeStaging = ancestry(root, main, staging)
  const stagingBeforeMain = ancestry(root, staging, main)
  if (mainBeforeStaging === 0 && stagingBeforeMain === 1) return [staging]
  if (mainBeforeStaging === 1 && stagingBeforeMain === 0) return [main]
  return [main, staging]
}

function revisions(root: string, remote: string, updates: string, head: string): string[] {
  if (!(remote && /^[A-Za-z0-9._-]+$/.test(remote))) throw new Error('invalid remote name')
  const main = git(root, 'rev-parse', '--verify', `refs/remotes/${remote}/main^{commit}`).trim()
  const mainBase = git(root, 'merge-base', main, head).trim()
  const staging = `refs/remotes/${remote}/staging`
  const exists = spawnSync('git', ['show-ref', '--verify', '--quiet', staging], { cwd: root })
  if (exists.status !== 0 && exists.status !== 1) throw new Error('cannot inspect staging ref')
  const records = pushRecords(updates)
  let result = [mainBase]
  if (
    exists.status === 0 &&
    !records.some(({ destination }) => destination === 'refs/heads/main')
  ) {
    const stagingSha = git(root, 'rev-parse', '--verify', `${staging}^{commit}`).trim()
    const stagingBase = git(root, 'merge-base', stagingSha, head).trim()
    result = trunkBases(root, mainBase, stagingBase)
  }
  for (const { old } of records) {
    if (old !== '0'.repeat(40)) result.push(git(root, 'merge-base', old, head).trim())
  }
  return result
}

function changedPaths(root: string): string[] {
  return [
    git(root, 'diff', '--no-renames', '--name-only', '-z', '--'),
    git(root, 'diff', '--cached', '--no-renames', '--name-only', '-z', '--'),
    git(root, 'ls-files', '--others', '--exclude-standard', '-z'),
  ].flatMap((output) => output.split('\0').filter(Boolean))
}

function pathReason(
  root: string,
  path: string,
  exceptions: string,
  apps: string[],
  base: string,
  kit: Set<string>,
): string | undefined {
  if (path === exceptions || path === 'config/product/inheritance.json')
    return `protected Product configuration: ${path}`
  if (
    !productOwnedPath(
      path,
      kit,
      (workspace) => apps.includes(workspace) || hasAppManifestAt(root, base, workspace),
    )
  )
    return `non-Product path: ${path}`
  try {
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink())
        return `working-tree symlink: ${path}`
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return `cannot inspect path: ${path}`
  }
}

function exceptionsFile(root: string): string {
  const zones = JSON.parse(readFileSync(join(root, 'config/kit/zero-edit-zones.json'), 'utf8'))
  const path = zones.exceptions_file
  if (path !== 'config/product/zero-edit-exceptions.json')
    throw new Error('invalid exceptions file')
  const data = JSON.parse(readFileSync(join(root, path), 'utf8'))
  if (data.version !== 1 || !Array.isArray(data.exceptions) || data.exceptions.length)
    throw new Error('zero-edit exceptions present or invalid')
  return path
}

function comparePaths(
  root: string,
  remote: string,
  updates: string,
  apps: string[],
  exceptions: string,
  head: string,
): string | undefined {
  const dirty = changedPaths(root)
  const kit = kitAppPrefixes(root)
  let nonempty = false
  for (const base of revisions(root, remote, updates, head)) {
    if (keepsFullSelection(root, base, head)) return 'Kit upgrade or symlink in comparison tree'
    const paths = [...committedPaths(root, base, head), ...dirty]
    if (paths.length) nonempty = true
    for (const path of paths) {
      const reason = pathReason(root, path, exceptions, apps, base, kit)
      if (reason) return reason
    }
  }
  if (!nonempty) return 'empty diff'
}

export function localCoverageSelection(
  root: string,
  remote: string,
  updates: string,
  apps: string[],
): string | undefined {
  try {
    if (!apps.length) return 'no Product Apps'
    if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false')
      return 'shallow repository'
    const exceptions = exceptionsFile(root)
    const head = git(root, 'rev-parse', '--verify', 'HEAD^{commit}').trim()
    if (
      git(root, 'ls-files', '--stage', '-z')
        .split('\0')
        .some((entry) => entry.startsWith('120000 '))
    )
      return 'symlink in index'
    return comparePaths(root, remote, updates, apps, exceptions, head)
  } catch (error) {
    return `cannot prove selection: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
  }
}
