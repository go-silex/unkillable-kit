import { execFileSync, spawnSync } from 'node:child_process'
import { committedPaths, hasSymlink, kitUpgraded, productOwnedPath } from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'
import { githubApi, verifiedRepository } from './root-gate-local-github'
import { exceptionsFile, headProductApps } from './root-gate-local-tree'

type Selection = { narrow: true } | { narrow: false; reason: string }
type Push = { old: string; destination: string }
const zero = '0'.repeat(40)
function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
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
      spawnSync('git', ['--no-replace-objects', 'check-ref-format', remoteRef], {
        cwd: root,
        stdio: 'ignore',
      }).status !== 0
    )
      throw new Error('invalid destination ref')
    if (commit(root, localSha) !== head) throw new Error('push does not match HEAD')
    return { old, destination: remoteRef }
  })
}
function verifiedPushUrl(root: string, remote: string, remoteUrl: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(remote)) throw new Error('invalid remote name')
  const urls = git(root, 'remote', 'get-url', '--push', '--all', remote)
    .replace(/\n$/, '')
    .split('\n')
  if (urls.length !== 1 || !urls[0] || /[\r\n\0]/.test(urls[0]))
    throw new Error('ambiguous push URL')
  const pushUrl = urls[0]
  if (!remoteUrl || remoteUrl !== pushUrl)
    throw new Error('push destination differs from configured URL')
  const lookup = git(root, 'ls-remote', '--get-url', pushUrl).replace(/\n$/, '')
  if (/[\r\n\0]/.test(lookup) || lookup !== pushUrl) throw new Error('push URL rewrites on fetch')
  return pushUrl
}
function advertisedTrunks(
  root: string,
  remote: string,
  remoteUrl: string,
): { pushUrl: string; repository: string; trunks: string[] } {
  const pushUrl = verifiedPushUrl(root, remote, remoteUrl)
  const repository = verifiedRepository(root, pushUrl)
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
    repository,
    trunks: [refs.get('main')!, ...(refs.has('staging') ? [refs.get('staging')!] : [])],
  }
}
function ancestry(root: string, ancestor: string, descendant: string): number | null {
  return spawnSync(
    'git',
    ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant],
    {
      cwd: root,
      stdio: 'ignore',
    },
  ).status
}
function provesStagingPullRequests(
  root: string,
  pushUrl: string,
  repository: string,
  records: Push[],
  staging: string,
): boolean {
  const owner = repository.split('/')[0]
  try {
    return records.every(({ old, destination }) => {
      if (old === zero) return false
      const advertised = git(root, 'ls-remote', '--heads', pushUrl, destination).trim()
      if (advertised !== `${old}\t${destination}`) return false
      const branch = destination.slice('refs/heads/'.length)
      const prs = githubApi(
        root,
        `repos/${repository}/pulls`,
        '-f',
        'state=open',
        '-f',
        `head=${owner}:${branch}`,
        '-f',
        'per_page=100',
      )
      if (!Array.isArray(prs) || prs.length !== 1) return false
      const pr = prs[0]
      return (
        typeof pr.number === 'number' &&
        pr.url?.toLowerCase() ===
          `https://api.github.com/repos/${repository.toLowerCase()}/pulls/${pr.number}` &&
        pr.html_url?.toLowerCase() ===
          `https://github.com/${repository.toLowerCase()}/pull/${pr.number}` &&
        pr.head?.sha === old &&
        pr.head?.ref === branch &&
        pr.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase() &&
        pr.base?.repo?.full_name?.toLowerCase() === repository.toLowerCase() &&
        pr.base?.ref === 'staging' &&
        pr.base?.sha === staging
      )
    })
  } catch {
    return false
  }
}
function pathReason(
  path: string,
  exceptions: string,
  apps: string[],
  kit: Set<string>,
): string | undefined {
  if (path === exceptions || path === 'config/product/inheritance.json')
    return `protected Product configuration: ${path}`
  if (!productOwnedPath(path, kit, (workspace) => apps.includes(workspace)))
    return `non-Product path: ${path}`
}
function firstPathReason(paths: string[], exceptions: string, apps: string[], kit: Set<string>) {
  for (const path of paths) {
    const reason = pathReason(path, exceptions, apps, kit)
    if (reason) return reason
  }
}
function checkMerge(
  root: string,
  trunk: string,
  head: string,
  checkPaths: (paths: string[]) => string | undefined,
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
  return checkPaths(paths)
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
  repository: string,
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
    provesStagingPullRequests(root, pushUrl, repository, records, staging)
  )
}
function comparePaths(
  root: string,
  remote: string,
  remoteUrl: string,
  updates: string,
  apps: string[],
  exceptions: string,
  head: string,
): string | undefined {
  const records = pushRecords(root, updates, head)
  const { pushUrl, repository, trunks } = advertisedTrunks(root, remote, remoteUrl)
  const kit = kitAppPrefixes(root)
  const checkPaths = (paths: string[]) => firstPathReason(paths, exceptions, apps, kit)
  const check = (base: string): string | undefined => {
    if (hasSymlink(root, base) || hasSymlink(root, head)) return 'symlink in comparison tree'
    if (kitUpgraded(root, base, head)) return 'Kit upgrade in comparison tree'
    const committed = committedPaths(root, base, head)
    if (!committed.length) return 'empty committed push diff'
    return checkPaths(committed)
  }
  const [main, staging] = trunks
  const mainReason = checkTrunk(root, main, head, check)
  const stagingReason = staging ? checkTrunk(root, staging, head, check) : undefined
  if (stagingReason) return stagingReason
  const stagingOnly = canUseStaging(root, pushUrl, repository, records, main, staging, mainReason)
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
  remoteUrl: string,
  updates: string,
  apps: string[],
): Selection {
  try {
    if (git(root, 'for-each-ref', 'refs/replace/'))
      return { narrow: false, reason: 'local replace refs present' }
    if (!apps.length) return { narrow: false, reason: 'no Product Apps' }
    if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false')
      return { narrow: false, reason: 'shallow repository' }
    if (
      git(root, 'ls-files', '-v', '-z')
        .split('\0')
        .some((entry) => /^[Sa-z]/.test(entry))
    )
      return { narrow: false, reason: 'hidden index modification' }
    if (git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'))
      return { narrow: false, reason: 'dirty or untracked working tree' }
    const head = commit(root, 'HEAD')
    const committedApps = headProductApps(root, head)
    if (
      apps.length !== committedApps.length ||
      [...apps].sort().some((app, index) => app !== committedApps[index])
    )
      return { narrow: false, reason: 'Product Apps differ from HEAD' }
    const exceptions = exceptionsFile(root, head)
    if (
      git(root, 'ls-files', '--stage', '-z')
        .split('\0')
        .some((entry) => entry.startsWith('120000 '))
    )
      return { narrow: false, reason: 'symlink in index' }
    const reason = comparePaths(root, remote, remoteUrl, updates, committedApps, exceptions, head)
    return reason ? { narrow: false, reason } : { narrow: true }
  } catch (error) {
    return {
      narrow: false,
      reason: error instanceof Error ? error.message.split('\n')[0] : String(error),
    }
  }
}
