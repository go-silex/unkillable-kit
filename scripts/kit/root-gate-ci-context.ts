import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { OMISSION_FILE } from './lib/kit-apps.ts'

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

export function pullRequestCheckout(root: string) {
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return
  const eventPath = process.env.GITHUB_EVENT_PATH
  if (!eventPath) throw new Error('missing pull-request event payload')
  const event = JSON.parse(readFileSync(eventPath, 'utf8'))
  const base: unknown = event?.pull_request?.base?.sha
  const head: unknown = event?.pull_request?.head?.sha
  const checkout = process.env.GITHUB_SHA ?? ''
  if (!(isSha(base) && isSha(head) && isSha(checkout)))
    throw new Error('malformed pull-request revisions')

  // GitHub evaluates quality on its merge commit, not on the PR branch in isolation.
  // Bind the checkout and its ordered parents without consulting mutable refs.
  if (git(root, 'rev-parse', '--is-shallow-repository').trim() !== 'false')
    throw new Error('shallow pull-request checkout')
  const parents = git(root, 'rev-list', '--parents', '-n', '1', 'HEAD').trim()
  const [actual, baseParent, headParent, extra] = parents.split(' ')
  const mismatch = 'pull-request payload does not match checkout and merge parents'
  if (actual !== checkout || headParent !== head || !isSha(baseParent) || extra)
    throw new Error(mismatch)
  const baseAdvanced = baseParent !== base
  if (
    baseAdvanced &&
    spawnSync('git', ['merge-base', '--is-ancestor', base, baseParent], {
      cwd: root,
      stdio: 'ignore',
    }).status !== 0
  )
    throw new Error(mismatch)
  // GitHub can build the exact merge checkout after its event's base advanced.
  // This proves the checkout, but both consumers retain full coverage of that change.
  return { base, baseParent, checkout, baseAdvanced }
}

export function committedPaths(root: string, base: string, head: string): string[] {
  // With renames disabled and submodule ignore policy overridden, cross-zone moves
  // and ignored gitlink updates remain visible.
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

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const defaultBlobMaxBytes = 64 * 1024 * 1024

export function hasAppManifestAt(root: string, revision: string, workspace: string): boolean {
  return typeof readCommittedBlob(root, revision, `${workspace}/package.json`) === 'string'
}

export function productAppLookup(
  root: string,
  revisions: readonly string[],
): (workspace: string) => boolean {
  const apps = new Map<string, boolean>()
  return (workspace: string) => {
    const cached = apps.get(workspace)
    if (cached !== undefined) return cached
    const owned = revisions.some((revision) => hasAppManifestAt(root, revision, workspace))
    apps.set(workspace, owned)
    return owned
  }
}

// ADR-0024 D4 lists the Product-owned paths: Product Apps, the `product` trees under config/,
// docs/ and scripts/, and Product workflows. Kit Apps are protected `apps/<name>/` prefixes.
export function productOwnedPath(
  path: string,
  kitApps: Set<string>,
  isProductApp: (workspace: string) => boolean,
): boolean {
  // An omission changes the Coverage topology, so even a declaration-only PR runs the full bar.
  if (path === OMISSION_FILE) return false
  const app = /^(apps\/[^/]+)\//.exec(path)
  if (app) return !kitApps.has(app[0]) && isProductApp(app[1])
  return (
    /^(?:config|docs|scripts)\/product\//.test(path) ||
    /^\.github\/workflows\/product-[^/]*$/.test(path)
  )
}

export function documentaryPath(path: string): boolean {
  return path === 'README.md' || path === 'docs/kit' || path.startsWith('docs/kit/')
}

const marker = 'config/product/inheritance.json'

/**
 * Reads an exact regular committed file blob at `revision` via Git object lookup (never the
 * working tree). Returns `undefined` when absent at a readable revision, `null` when lookup fails
 * (e.g. unavailable revision), the entry is not an exact regular file blob (directory, symlink, or
 * gitlink), exceeds `maxBytes`, fails to read, or contains invalid UTF-8 bytes, or the strictly
 * decoded UTF-8 text otherwise.
 */
export function readCommittedBlob(
  root: string,
  revision: string,
  path: string,
  maxBytes = defaultBlobMaxBytes,
): string | null | undefined {
  try {
    const entry = git(root, 'ls-tree', '-z', '--full-tree', revision, '--', `:(literal)${path}`)
    if (!entry) return undefined
    const match = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)\0$/.exec(entry)
    if (!match || match[2] !== path) return null
    const bytes = execFileSync('git', ['cat-file', 'blob', match[1]], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: maxBytes,
    })
    return utf8Strict.decode(bytes)
  } catch {
    return null
  }
}

// The Kit commit that a tree inherits: undefined without a marker, null for a marker that does
// not name one full commit SHA. Like preflight, it accepts a padded or uppercase SHA.
function kitPin(root: string, revision: string): string | null | undefined {
  try {
    const blob = readCommittedBlob(root, revision, marker)
    if (blob === undefined || blob === null) return blob
    const pin: unknown = JSON.parse(blob).upstreamCommit
    const sha = typeof pin === 'string' ? pin.trim().toLowerCase() : ''
    return isSha(sha) ? sha : null
  } catch {
    return null
  }
}

// Checks read files through the filesystem. Behind a symlink, a change to the target does not
// show under the path that a check reads, so a tree holding one cannot narrow a selection.
export function hasSymlink(root: string, revision: string): boolean {
  const modes = spawnSync(
    'git',
    ['ls-tree', '-r', '--full-tree', '--format=%(objectmode)', revision],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  )
  if (modes.error) throw modes.error
  if (modes.status !== 0) throw new Error(`git ls-tree ${revision} failed: ${modes.stderr}`)
  return modes.stdout.split('\n').includes('120000')
}

// ADR-0024 D4: a Kit upgrade, or a symlink in either tree, keeps every pull-request selection.
export function keepsFullSelection(root: string, base: string, head: string): boolean {
  return kitUpgraded(root, base, head) || hasSymlink(root, base) || hasSymlink(root, head)
}

// ADR-0024 D4: a Kit upgrade changes the inherited Kit commit, and selects everything. A tree
// with no marker on either side is not a Product; a marker on one side only, or one that does
// not name a commit, is uncertain.
export function kitUpgraded(root: string, base: string, head: string): boolean {
  const before = kitPin(root, base)
  const after = kitPin(root, head)
  if (before === undefined && after === undefined) return false
  return !before || before !== after
}
