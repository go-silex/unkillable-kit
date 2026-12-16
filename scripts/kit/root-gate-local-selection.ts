import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { productOwnedPath } from './root-gate-ci-context'
import { kitAppPrefixes } from './root-gate-enrollment'
import { selectTouchedProductApps } from './root-gate-local-apps'
import { exceptionsFile, headProductApps, localKeepsFullSelection } from './root-gate-local-tree'

export type LocalCoverageSelection =
  | { kind: 'full'; reason: string }
  | { kind: 'product'; workspaces: string[]; fallbackReason?: string }

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}
function commit(root: string, ref: string): string {
  return git(root, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim()
}
function ancestor(root: string, base: string, head: string): boolean {
  const result = spawnSync(
    'git',
    ['--no-replace-objects', 'merge-base', '--is-ancestor', base, head],
    { cwd: root, stdio: 'ignore' },
  )
  if (result.status !== 0 && result.status !== 1) throw new Error('cannot compare ancestry')
  return result.status === 0
}
function mergeBase(root: string, base: string, head: string): string {
  const result = spawnSync('git', ['--no-replace-objects', 'merge-base', '--all', base, head], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.status !== 0 && result.status !== 1) throw new Error('cannot compute merge base')
  const bases = result.stdout.trim().split('\n').filter(Boolean)
  if (bases.length !== 1) throw new Error('ambiguous merge base')
  return bases[0]
}
function trackingRef(root: string, ref: string): string | undefined {
  const result = spawnSync('git', ['--no-replace-objects', 'show-ref', '--verify', '--hash', ref], {
    cwd: root,
    encoding: 'utf8',
  })
  if (result.status !== 0) return undefined
  const sha = result.stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(sha) || git(root, 'cat-file', '-t', sha).trim() !== 'commit')
    throw new Error(`invalid tracking ref ${ref}`)
  return sha
}
function gitCommonDir(root: string): string {
  const raw = execFileSync(
    'git',
    ['--no-replace-objects', 'rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const dir = new TextDecoder('utf-8', { fatal: true })
    .decode(raw)
    .replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '')
  if (!dir) throw new Error('missing git common dir')
  return dir
}
function absentStaging(root: string, remote: string, ref: string): boolean {
  const exists = spawnSync('git', ['--no-replace-objects', 'show-ref', '--exists', ref], {
    cwd: root,
    stdio: 'ignore',
  })
  if (exists.status === 129) {
    // Git < 2.43 lacks `show-ref --exists` and supports only the files ref backend.
    const listed = spawnSync(
      'git',
      ['--no-replace-objects', 'for-each-ref', '--format=%(objectname)', ref],
      { cwd: root, encoding: 'utf8' },
    )
    if (listed.status !== 0 || listed.stdout || listed.stderr) return false
  } else if (exists.status !== 2) {
    return false
  }
  const sym = spawnSync('git', ['--no-replace-objects', 'symbolic-ref', '--quiet', ref], {
    cwd: root,
    stdio: 'ignore',
  })
  if (sym.status === 0) return false
  try {
    lstatSync(join(gitCommonDir(root), 'refs', 'remotes', remote, 'staging'))
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}
function hasGraftOverride(root: string): boolean {
  if (process.env.GIT_GRAFT_FILE) return true
  const grafts = join(gitCommonDir(root), 'info', 'grafts')
  try {
    const stat = lstatSync(grafts)
    if (!stat.isFile()) return true
    return readFileSync(grafts, 'utf8')
      .split('\n')
      .some((line) => {
        const trimmed = line.trim()
        return trimmed.length > 0 && !trimmed.startsWith('#')
      })
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}
function localCommittedPaths(root: string, base: string, head: string): string[] {
  return git(
    root,
    'diff',
    '--ignore-submodules=none',
    '--no-renames',
    '--name-only',
    '-z',
    base,
    head,
    '--',
  )
    .split('\0')
    .filter(Boolean)
}
function localBases(root: string, remote: string, head: string): string[] {
  const main = trackingRef(root, `refs/remotes/${remote}/main`)
  if (!main) throw new Error('unreadable main tracking ref')
  const stagingRef = `refs/remotes/${remote}/staging`
  const staging = trackingRef(root, stagingRef)
  if (!staging) {
    if (!absentStaging(root, remote, stagingRef)) throw new Error('unreadable staging tracking ref')
    return [mergeBase(root, main, head)]
  }
  const mainBase = mergeBase(root, main, head)
  const stagingBase = mergeBase(root, staging, head)
  if (
    ancestor(root, main, staging) &&
    mainBase !== stagingBase &&
    ancestor(root, mainBase, stagingBase)
  )
    return [stagingBase]
  return [mainBase, stagingBase]
}
function oldBases(root: string, updates: string, head: string): string[] {
  const lines = updates.split('\n')
  if (!updates || Buffer.byteLength(updates) > 4096 || lines.some((line) => !line))
    throw new Error('invalid push updates')
  const bases: string[] = []
  for (const line of lines) {
    const old = validPush(root, line, head)
    if (old !== '0'.repeat(40)) {
      const previous = commit(root, old)
      bases.push(mergeBase(root, previous, head), previous)
    }
  }
  return bases
}
function validPush(root: string, line: string, head: string): string {
  const fields = line.trim().split(/\s+/)
  if (fields.length !== 4) throw new Error('invalid push update')
  const [source, sha, ref, old] = fields
  if (
    !(/^[0-9a-f]{40}$/.test(sha) && /^[0-9a-f]{40}$/.test(old)) ||
    source === '(delete)' ||
    sha === '0'.repeat(40)
  )
    throw new Error('invalid push SHA or deletion')
  if (!ref.startsWith('refs/heads/') || ref === 'refs/heads/main' || ref === 'refs/heads/staging')
    throw new Error('trunk or non-branch push')
  if (
    spawnSync('git', ['--no-replace-objects', 'check-ref-format', ref], {
      cwd: root,
      stdio: 'ignore',
    }).status !== 0
  )
    throw new Error('invalid destination ref')
  if (commit(root, sha) !== head) throw new Error('push does not match HEAD')
  return old
}
function checkRanges(
  root: string,
  bases: string[],
  head: string,
  apps: string[],
  exceptions: string,
): { kind: 'full'; reason: string } | { kind: 'paths'; paths: Set<string> } {
  const kit = kitAppPrefixes(root)
  const collected = new Set<string>()
  for (const base of bases) {
    if (localKeepsFullSelection(root, base, head))
      return { kind: 'full', reason: 'Kit upgrade or symlink in comparison tree' }
    const paths = localCommittedPaths(root, base, head)
    if (!paths.length) return { kind: 'full', reason: 'empty committed diff' }
    for (const path of paths) {
      if (
        path === exceptions ||
        path === 'config/product/inheritance.json' ||
        !productOwnedPath(path, kit, (workspace) => apps.includes(workspace))
      )
        return { kind: 'full', reason: `non-Product path: ${path}` }
      collected.add(path)
    }
  }
  return { kind: 'paths', paths: collected }
}
function cleanRepoReason(root: string): string | undefined {
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false')
    return 'shallow repository'
  if (hasGraftOverride(root)) return 'grafted repository'
  for (const args of [
    ['config', '--get-all', 'extensions.partialClone'],
    ['config', '--get-regexp', '^remote\\..*\\.promisor$'],
  ]) {
    const result = spawnSync('git', ['--no-replace-objects', ...args], {
      cwd: root,
      stdio: 'ignore',
    })
    if (result.status !== 1) return 'partial clone repository'
  }
  if ('GIT_REPLACE_REF_BASE' in process.env || git(root, 'for-each-ref', 'refs/replace/'))
    return 'local replace refs present'
  if (
    git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none')
  )
    return 'dirty or untracked working tree'
  if (
    git(root, 'ls-files', '-v', '-z')
      .split('\0')
      .some((entry) => /^[Sa-z]/.test(entry))
  )
    return 'hidden index modification'
  if (
    git(root, 'ls-files', '--stage', '-z')
      .split('\0')
      .some((entry) => entry.startsWith('120000 '))
  )
    return 'symlink in index'
  return undefined
}
export function localCoverageSelection(
  root: string,
  remote: string,
  updates: string,
  apps: string[],
): LocalCoverageSelection {
  try {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remote))
      return { kind: 'full', reason: 'invalid remote name' }
    if (!apps.length) return { kind: 'full', reason: 'no Product Apps' }
    const repoReason = cleanRepoReason(root)
    if (repoReason) return { kind: 'full', reason: repoReason }
    const head = commit(root, 'HEAD')
    const committed = headProductApps(root, head)
    if (
      apps.length !== committed.length ||
      [...apps].sort().some((app, index) => app !== committed[index])
    )
      return { kind: 'full', reason: 'Product Apps differ from HEAD' }
    const exceptions = exceptionsFile(root, head)
    const rangeResult = checkRanges(
      root,
      [...localBases(root, remote, head), ...oldBases(root, updates, head)],
      head,
      committed,
      exceptions,
    )
    if (rangeResult.kind === 'full') return rangeResult
    const scope = selectTouchedProductApps(root, head, apps, rangeResult.paths)
    if (scope.kind === 'all')
      return { kind: 'product', workspaces: [...apps], fallbackReason: scope.reason }
    return { kind: 'product', workspaces: scope.workspaces }
  } catch (error) {
    return {
      kind: 'full',
      reason: `cannot prove selection: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
    }
  }
}
