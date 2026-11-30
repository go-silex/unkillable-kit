import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseJsoncStrict } from './jsonc-strict.ts'
import {
  isUnderKitApp,
  KitAppsError,
  loadKitApps,
  OMISSION_FILE,
  parseKitRoster,
  ZONES_FILE,
} from './kit-apps.ts'
import { reachable } from './omitted-lock-rows.ts'

type GitResult = { code: number; out: string }
type GitCommand = (...args: string[]) => Promise<GitResult>
type Git = {
  read: GitCommand
  quiet: GitCommand
  write: GitCommand
  blob: (id: string) => Promise<GitResult>
}

export type Omissions = {
  omitted: string[]
  retained: string[]
  retired: string[]
  bases: string[]
}

const lockFile = 'bun.lock'
const text = (bytes: string) => Buffer.from(bytes, 'latin1').toString('utf8')
const displayPath = (bytes: string) => JSON.stringify(text(bytes))

async function mergeBases(tip: string, git: Git): Promise<string[]> {
  const result = await git.read('merge-base', '--all', 'HEAD', tip)
  if (result.code !== 0)
    throw new KitAppsError('cannot find the merge base to check incoming paths')
  return result.out.split('\n')
}

export async function planUpgradeOmissions(
  root: string,
  tip: string,
  env: NodeJS.ProcessEnv,
  git: Git,
): Promise<Omissions | undefined> {
  if (!lstatSync(join(root, OMISSION_FILE), { throwIfNoEntry: false })) return undefined
  const { omitted, inheritedCommit } = loadKitApps(root, env)
  const zones = await git.read('show', `${tip}:${ZONES_FILE}`)
  if (zones.code !== 0) throw new KitAppsError(`cannot read ${ZONES_FILE} at the incoming Kit tip`)
  const roster = parseKitRoster(text(zones.out), `${tip}:${ZONES_FILE}`)
  const retained = omitted.filter((name) => roster.apps.includes(name))
  const revoked = retained.filter((name) => !roster.omittable.includes(name))
  if (revoked.length) {
    throw new KitAppsError(
      `${revoked.join(', ')}: no longer omittable at the incoming Kit tip; restore each App from the inherited commit ${inheritedCommit}, drop its entry in your own commit, then upgrade`,
    )
  }
  const bases = await mergeBases(tip, git)
  return {
    omitted,
    retained,
    retired: omitted.filter((name) => !roster.apps.includes(name)),
    bases,
  }
}

/**
 * Git can overwrite an ignored file even with --no-overwrite-ignore. Inspect the
 * default merge's output, including paths Git synthesizes for conflict/rename handling.
 */
export async function checkIgnoredCollisions(root: string, tip: string, git: Git): Promise<void> {
  const listing = await git.read(
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '--no-empty-directory',
    '-z',
  )
  if (listing.code !== 0) throw new KitAppsError('cannot check for ignored files before the merge')
  if (!listing.out) return
  const ignored = new Set(listing.out.split('\0'))
  const parents = new Set<string>()
  for (const entry of ignored) {
    for (let dir = dirname(entry.replace(/\/$/, '')); dir !== '.'; dir = dirname(dir))
      parents.add(dir)
  }
  // The preview writes Git objects, but does not touch the index or worktree.
  const preview = await git.read('merge-tree', '--write-tree', '--name-only', '-z', 'HEAD', tip)
  const tree = preview.out.split('\0', 1)[0].trim()
  if ((preview.code !== 0 && preview.code !== 1) || !/^[a-f0-9]+$/.test(tree))
    throw new KitAppsError('cannot preview the merge to check for ignored file collisions')
  const diff = await git.read(
    'diff',
    '--no-renames',
    '--name-only',
    '--diff-filter=AMT',
    '-z',
    'HEAD',
    tree,
  )
  if (diff.code !== 0)
    throw new KitAppsError('cannot check which merged paths may overwrite ignored files')
  for (const path of diff.out.split('\0')) {
    if (path && collidesWithIgnored(root, path, ignored, parents))
      throw new KitAppsError(
        `merged path would overwrite ignored content: ${displayPath(path)}; move the ignored content before upgrading`,
      )
  }
}

function collidesWithIgnored(
  root: string,
  path: string,
  ignored: Set<string>,
  parents: Set<string>,
): boolean {
  if (ignored.has(path) || ignored.has(`${path}/`) || parents.has(path)) return true
  const parts = path.split('/')
  let prefix = ''
  let ignoredDir = false
  for (const part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part
    if (ignored.has(prefix)) return true
    ignoredDir ||= ignored.has(`${prefix}/`)
    if (!ignoredDir) continue
    const absolute = Buffer.concat([Buffer.from(root + sep), Buffer.from(prefix, 'latin1')])
    const entry = lstatSync(absolute, { throwIfNoEntry: false })
    if (!entry) return false
    if (!entry.isDirectory() || prefix === path) return true
  }
  return false
}

function refuseCrossingRenames(omitted: string[], output: string, side: string) {
  const fields = output.split('\0')
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const from = fields[i + 1]
    const to = fields[i + 2]
    if (omitted.some((app) => isUnderKitApp(from, app) !== isUnderKitApp(to, app))) {
      throw new KitAppsError(
        `rename crosses an omitted Kit App prefix (${side}): ${displayPath(from)} → ${displayPath(to)}; merge manually without discarding the renamed file`,
      )
    }
  }
}

export async function checkOmissionRenames(plan: Omissions, tip: string, git: Git): Promise<void> {
  for (const base of plan.bases) {
    for (const side of ['HEAD', tip]) {
      const diff = await git.read(
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--find-renames',
        '-l0',
        '--diff-filter=R',
        '--name-status',
        '-z',
        base,
        side,
      )
      if (diff.code !== 0)
        throw new KitAppsError('cannot check renames across omitted Kit App prefixes')
      refuseCrossingRenames(plan.omitted, diff.out, side === 'HEAD' ? 'Product' : 'incoming Kit')
    }
  }
}

export async function reportOmissionChanges(plan: Omissions, tip: string, git: Git): Promise<void> {
  const pending = new Set<string>()
  const prefixes = plan.omitted.map((name) => `:(literal)apps/${name}`)
  for (const base of plan.bases) {
    const diff = await git.read(
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      base,
      tip,
      '--',
      ...prefixes,
    )
    if (diff.code !== 0)
      throw new KitAppsError('cannot report pending changes under omitted Kit App prefixes')
    for (const path of diff.out.split('\0')) if (path) pending.add(path)
  }
  for (const path of pending) console.log(`pruned on merge: ${displayPath(path)} (omitted Kit App)`)
}

export async function updateRetiredOmissions(
  root: string,
  plan: Omissions,
  git: Git,
): Promise<void> {
  if (!plan.retired.length) return
  let result: GitResult
  if (plan.retained.length) {
    writeFileSync(
      join(root, OMISSION_FILE),
      `${JSON.stringify({ version: 1, apps: plan.retained }, null, 2)}\n`,
    )
    result = await git.write('add', '--', OMISSION_FILE)
  } else {
    result = await git.write('rm', '-q', '--', OMISSION_FILE)
  }
  if (result.code !== 0)
    throw new KitAppsError(
      'could not stage the updated Kit App omission declaration; merge remains open',
    )
  console.log(
    `removed retired Kit App entries from the omission declaration: ${plan.retired.join(', ')}`,
  )
}

async function lockConflictInputs(plan: Omissions, tip: string, git: Git) {
  // Resolve only the original three-way conflict, never unrelated index stages.
  if (plan.bases.length !== 1) return
  const stages = await git.read('ls-files', '--unmerged', '--', lockFile)
  const objects = stages.out.match(
    /^100644 ([a-f0-9]+) 1\tbun\.lock\n100644 ([a-f0-9]+) 2\tbun\.lock\n100644 ([a-f0-9]+) 3\tbun\.lock$/,
  )
  if (stages.code !== 0 || !objects) return
  const revisions = [plan.bases[0], 'HEAD', tip].map((rev) => `${rev}:${lockFile}`)
  const ids = await git.quiet('rev-parse', ...revisions)
  if (ids.code !== 0 || ids.out !== objects.slice(1).join('\n')) return
  const base = await git.blob(objects[1])
  const ours = objects[2] === objects[1] ? base : await git.blob(objects[2])
  const theirs = await git.blob(objects[3])
  if (base.code !== 0 || ours.code !== 0 || theirs.code !== 0) return
  const baseBytes = Buffer.from(base.out, 'latin1')
  return {
    base: baseBytes,
    ours: ours === base ? baseBytes : Buffer.from(ours.out, 'latin1'),
    theirs: Buffer.from(theirs.out, 'latin1'),
  }
}

type Rows = Record<string, unknown>
type Lock = Rows & { workspaces: Rows; packages: Rows }
const lockDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function isRows(value: unknown): value is Rows {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLock(value: unknown): value is Lock {
  return isRows(value) && isRows(value.workspaces) && isRows(value.packages)
}

function parseLock(source: Uint8Array, label: string): Lock {
  try {
    const lock = parseJsoncStrict(lockDecoder.decode(source))
    if (!isLock(lock)) throw new Error('expected workspaces and packages objects')
    return lock
  } catch (error) {
    throw new KitAppsError(`cannot read ${label} bun.lock: ${String(error)}; merge remains open`)
  }
}

const rowAt = (rows: Rows, key: string): unknown =>
  Object.hasOwn(rows, key) ? rows[key] : undefined

/** JSON values are merge units; undefined is the absence of a unit, not a row value. */
function mergeRows(
  unit: string,
  base: Rows,
  ours: Rows,
  theirs: Rows,
  canDrop?: (key: string) => boolean,
) {
  const result: Rows = Object.create(null)
  const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])
  for (const key of keys) {
    const b = rowAt(base, key)
    const o = rowAt(ours, key)
    const t = rowAt(theirs, key)
    if (isDeepStrictEqual(o, b)) {
      if (t !== undefined) result[key] = t
    } else if (isDeepStrictEqual(t, b) || isDeepStrictEqual(o, t)) {
      if (o !== undefined) result[key] = o
    } else if (o !== undefined || !canDrop?.(key)) {
      throw new KitAppsError(
        `bun.lock conflict at ${unit}[${JSON.stringify(key)}]; resolve manually; merge remains open`,
      )
    }
  }
  return result
}

type LockInputs = { base: Uint8Array; ours: Uint8Array; theirs: Uint8Array }

function omittedOnlyPackages(tip: Lock, omitted: Set<string>): Set<string> {
  const retained = Object.keys(tip.workspaces).filter((path) => !omitted.has(path))
  const exclusive = reachable(tip, [...omitted])
  for (const key of reachable(tip, retained)) exclusive.delete(key)
  return exclusive
}

function mergeLock(inputs: LockInputs, plan: Omissions): Lock {
  const {
    workspaces: baseWorkspaces,
    packages: basePackages,
    ...base
  } = parseLock(inputs.base, 'merge-base')
  const {
    workspaces: ourWorkspaces,
    packages: ourPackages,
    ...ours
  } = parseLock(inputs.ours, 'Product')
  const tip = parseLock(inputs.theirs, 'tip')
  const { workspaces: theirWorkspaces, packages: theirPackages, ...theirs } = tip
  const omitted = new Set(plan.omitted.map((name) => `apps/${name}`))
  let exclusive: Set<string> | undefined
  return {
    ...mergeRows('lock', base, ours, theirs),
    workspaces: mergeRows('workspaces', baseWorkspaces, ourWorkspaces, theirWorkspaces, (key) =>
      omitted.has(key),
    ),
    packages: mergeRows('packages', basePackages, ourPackages, theirPackages, (key) => {
      exclusive ??= omittedOnlyPackages(tip, omitted)
      return exclusive.has(key)
    }),
  }
}

function rewriteMismatch(merged: Lock, result: Lock): string | undefined {
  const { workspaces: mergedWorkspaces, packages: mergedPackages, ...mergedSettings } = merged
  const { workspaces, packages, ...settings } = result
  if (!isDeepStrictEqual(mergedSettings, settings)) return 'top-level lock settings'
  for (const [unit, mergedRows, rows] of [
    ['workspaces', mergedWorkspaces, workspaces],
    ['packages', mergedPackages, packages],
  ] as const) {
    for (const [key, row] of Object.entries(rows)) {
      if (!isDeepStrictEqual(rowAt(mergedRows, key), row)) return `${unit}[${JSON.stringify(key)}]`
    }
  }
}

export async function resolveOmittedLockConflict(
  root: string,
  tip: string,
  plan: Omissions,
  git: Git,
  rewrite: () => Promise<GitResult>,
): Promise<void> {
  const path = join(root, lockFile)
  const inputs = await lockConflictInputs(plan, tip, git)
  if (!(inputs && lstatSync(path, { throwIfNoEntry: false })?.isFile())) return
  const merged = mergeLock(inputs, plan)
  const conflict = readFileSync(path)
  let verified = false
  try {
    // Bun uses the merged manifests (the Apps have already been pruned). This install writes
    // only the lock, runs no scripts, and does not change the unmerged index stages.
    writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`)
    if ((await rewrite()).code !== 0) {
      throw new KitAppsError(
        'offline bun.lock pruning failed; warm the Bun cache or resolve the lock manually; merge remains open',
      )
    }
    const mismatch = rewriteMismatch(merged, parseLock(readFileSync(path), 'offline rewritten'))
    if (mismatch !== undefined)
      throw new KitAppsError(
        `offline bun.lock rewrite did not only remove rows (changed ${mismatch}); merge remains open`,
      )
    verified = true
  } finally {
    if (!verified) writeFileSync(path, conflict)
  }
  if ((await git.write('add', '--', lockFile)).code !== 0)
    throw new KitAppsError('could not stage the resolved bun.lock; merge remains open')
  console.log('resolved bun.lock conflict by keeping omitted Kit App rows deleted')
}
