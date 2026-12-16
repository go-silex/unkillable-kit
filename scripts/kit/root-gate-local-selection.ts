import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  committedPaths,
  hasAppManifestAt,
  hasSymlink,
  kitUpgraded,
  productOwnedPath,
} from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'

type Selection = { narrow: true } | { narrow: false; reason: string }
type Push = { old: string; destination: string }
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
    return { old, destination: remoteRef }
  })
}
function verifiedPushUrl(root: string, remote: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error('invalid remote name')
  const urls = git(root, 'remote', 'get-url', '--push', '--all', remote).trim().split('\n')
  if (urls.length !== 1 || !urls[0]) throw new Error('ambiguous push URL')
  const pushUrl = urls[0]
  if (git(root, 'ls-remote', '--get-url', pushUrl).trim() !== pushUrl)
    throw new Error('push URL rewrites on fetch')
  return pushUrl
}
function advertisedTrunks(root: string, remote: string): { pushUrl: string; trunks: string[] } {
  const pushUrl = verifiedPushUrl(root, remote)
  let lines: string[]
  try {
    lines = git(root, 'ls-remote', '--heads', pushUrl, 'refs/heads/main', 'refs/heads/staging')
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
  return {
    pushUrl,
    trunks: [refs.get('main')!, ...(refs.has('staging') ? [refs.get('staging')!] : [])],
  }
}
function ancestry(root: string, ancestor: string, descendant: string): number | null {
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd: root,
    stdio: 'ignore',
  }).status
}
function provesStagingPullRequests(
  root: string,
  pushUrl: string,
  records: Push[],
  staging: string,
): boolean {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(
    pushUrl,
  )
  if (!match) return false
  const repository = match[1]
  const owner = repository.split('/')[0]
  try {
    return records.every(({ old, destination }) => {
      if (old === zero) return false
      const advertised = git(root, 'ls-remote', '--heads', pushUrl, destination).trim()
      if (advertised !== `${old}\t${destination}`) return false
      const branch = destination.slice('refs/heads/'.length)
      const prs = JSON.parse(
        execFileSync(
          'gh',
          [
            'api',
            '--method',
            'GET',
            `repos/${repository}/pulls`,
            '-f',
            'state=open',
            '-f',
            `head=${owner}:${branch}`,
            '-f',
            'per_page=100',
          ],
          { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      )
      if (!Array.isArray(prs) || prs.length !== 1) return false
      const pr = prs[0]
      return (
        pr.head?.sha === old &&
        pr.head?.ref === branch &&
        pr.head?.repo?.full_name === repository &&
        pr.base?.repo?.full_name === repository &&
        pr.base?.ref === 'staging' &&
        pr.base?.sha === staging
      )
    })
  } catch {
    return false
  }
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
}
function firstPathReason(
  root: string,
  paths: string[],
  exceptions: string,
  apps: string[],
  base: string,
  kit: Set<string>,
) {
  for (const path of paths) {
    const reason = pathReason(root, path, exceptions, apps, base, kit)
    if (reason) return reason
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
function checkMerge(
  root: string,
  trunk: string,
  head: string,
  checkPaths: (base: string, paths: string[]) => string | undefined,
): string | undefined {
  let tree: string
  try {
    tree = git(root, 'merge-tree', '--write-tree', '--no-messages', trunk, head).trim()
  } catch {
    return 'cannot merge trunk and HEAD'
  }
  if (!/^[0-9a-f]{40}$/.test(tree)) return 'invalid merge tree'
  if (hasSymlink(root, tree)) return 'symlink in merge tree'
  const paths = committedPaths(root, trunk, tree)
  if (!paths.length) return 'empty merge diff'
  return checkPaths(trunk, paths)
}
function checkTrunk(
  root: string,
  trunk: string,
  head: string,
  check: (base: string) => string | undefined,
) {
  if (hasSymlink(root, trunk)) return 'symlink in comparison tree'
  return check(git(root, 'merge-base', trunk, head).trim()) ?? check(trunk)
}
function canUseStaging(
  root: string,
  pushUrl: string,
  records: Push[],
  main: string,
  staging: string | undefined,
  reason: string | undefined,
): boolean {
  return (
    !!reason &&
    reason !== 'empty committed push diff' &&
    reason !== 'symlink in comparison tree' &&
    !!staging &&
    ancestry(root, main, staging) === 0 &&
    provesStagingPullRequests(root, pushUrl, records, staging)
  )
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
  const { pushUrl, trunks } = advertisedTrunks(root, remote)
  const kit = kitAppPrefixes(root)
  const checkPaths = (base: string, paths: string[]) =>
    firstPathReason(root, paths, exceptions, apps, base, kit)
  const check = (base: string): string | undefined => {
    if (hasSymlink(root, base) || hasSymlink(root, head)) return 'symlink in comparison tree'
    if (kitUpgraded(root, base, head)) return 'Kit upgrade in comparison tree'
    const committed = committedPaths(root, base, head)
    if (!committed.length) return 'empty committed push diff'
    return checkPaths(base, committed)
  }
  const [main, staging] = trunks
  const mainReason = checkTrunk(root, main, head, check)
  const stagingReason = staging ? checkTrunk(root, staging, head, check) : undefined
  if (stagingReason) return stagingReason
  const stagingOnly = canUseStaging(root, pushUrl, records, main, staging, mainReason)
  if (mainReason && !stagingOnly) return mainReason
  for (const trunk of stagingOnly ? [staging!] : trunks) {
    const reason = checkMerge(root, trunk, head, checkPaths)
    if (reason) return reason
  }
  for (const { old } of records) {
    if (old === zero) continue
    const oldCommit = commit(root, old)
    const reason = check(git(root, 'merge-base', oldCommit, head).trim()) ?? check(oldCommit)
    if (reason) return reason
  }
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
    if (git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'))
      return { narrow: false, reason: 'dirty or untracked working tree' }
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
