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

type Selection = { narrow: true } | { narrow: false; reason: string }
type Push = { old: string }
const zero = '0'.repeat(40)
function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}
function commit(root: string, sha: string): string {
  return git(root, 'rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`).trim()
}
function pushRecords(root: string, updates: string, head: string): Push[] {
  const lines = updates.split('\n').filter(Boolean)
  if (!lines.length) throw new Error('missing push updates')
  return lines.map((line) => {
    const fields = line.trim().split(/\s+/)
    if (fields.length !== 4) throw new Error('invalid push update')
    const [localRef, localSha, remoteRef, old] = fields
    if (!(/^[0-9a-f]{40}$/.test(localSha) && /^[0-9a-f]{40}$/.test(old)))
      throw new Error('invalid push SHA')
    if (localRef === '(delete)' || localSha === zero) throw new Error('deletion push')
    if (
      !remoteRef.startsWith('refs/heads/') ||
      remoteRef === 'refs/heads/main' ||
      remoteRef === 'refs/heads/staging'
    )
      throw new Error('direct trunk or non-branch push')
    if (
      spawnSync('git', ['check-ref-format', remoteRef], { cwd: root, stdio: 'ignore' }).status !== 0
    )
      throw new Error('invalid destination ref')
    if (commit(root, localSha) !== head) throw new Error('push does not match HEAD')
    return { old }
  })
}
function advertisedTrunks(root: string, remote: string): string[] {
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error('invalid remote name')
  let lines: string[]
  try {
    lines = git(root, 'ls-remote', '--heads', remote, 'refs/heads/main', 'refs/heads/staging')
      .trim()
      .split('\n')
      .filter(Boolean)
  } catch {
    throw new Error('cannot verify remote trunks')
  }
  const refs = new Map<string, string>()
  for (const line of lines) {
    const match = /^([0-9a-f]{40})\trefs\/heads\/(main|staging)$/.exec(line)
    if (!match || refs.has(match[2])) throw new Error('cannot verify remote trunks')
    refs.set(match[2], match[1])
  }
  if (!refs.has('main')) throw new Error('cannot verify remote trunks')
  for (const [name, sha] of refs) {
    try {
      if (commit(root, `refs/remotes/${remote}/${name}`) !== sha) throw new Error('mismatch')
    } catch {
      throw new Error('stale tracking refs')
    }
  }
  return [refs.get('main')!, ...(refs.has('staging') ? [refs.get('staging')!] : [])]
}
function ancestry(root: string, ancestor: string, descendant: string): number | null {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: root,
    stdio: 'ignore',
  }).status
}
function comparisonBases(root: string, remote: string, records: Push[], head: string): string[] {
  const [main, staging] = advertisedTrunks(root, remote)
  let trunks = [main]
  let divergent = false
  if (staging && main !== staging) {
    const a = ancestry(root, main, staging)
    const b = ancestry(root, staging, main)
    if (a === 0 && b === 1) trunks = [staging]
    else if (a !== 1 || b !== 0) {
      trunks = [main, staging]
      divergent = true
    }
  }
  const bases = trunks.map((trunk) => git(root, 'merge-base', trunk, head).trim())
  if (divergent) bases.push(...trunks)
  for (const { old } of records) {
    if (old === zero) continue
    const oldCommit = commit(root, old)
    bases.push(git(root, 'merge-base', oldCommit, head).trim(), oldCommit)
  }
  return bases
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
    for (let i = 1; i <= parts.length; i++)
      if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink())
        return `working-tree symlink: ${path}`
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
  const records = pushRecords(root, updates, head)
  const bases = comparisonBases(root, remote, records, head)
  const dirty = changedPaths(root)
  const kit = kitAppPrefixes(root)
  let nonempty = false
  for (const base of bases) {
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
): Selection {
  try {
    if (!apps.length) return { narrow: false, reason: 'no Product Apps' }
    if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false')
      return { narrow: false, reason: 'shallow repository' }
    const exceptions = exceptionsFile(root)
    const head = commit(root, 'HEAD')
    if (
      git(root, 'ls-files', '--stage', '-z')
        .split('\0')
        .some((entry) => entry.startsWith('120000 '))
    )
      return { narrow: false, reason: 'symlink in index' }
    const reason = comparePaths(root, remote, updates, apps, exceptions, head)
    return reason ? { narrow: false, reason } : { narrow: true }
  } catch (error) {
    return {
      narrow: false,
      reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
    }
  }
}
