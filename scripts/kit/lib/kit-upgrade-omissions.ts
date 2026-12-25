import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseJsoncStrict, parsePackageManifest } from './jsonc-strict.ts'
import { KitAppsError, loadKitApps, OMISSION_FILE, parseKitRoster, ZONES_FILE } from './kit-apps.ts'
import { PATCHES, reachable, resolutionMismatch, rowIdents } from './omitted-lock-rows.ts'

type GitResult = { code: number; out: string }
type GitCommand = (...args: string[]) => Promise<GitResult>
export type Git = {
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
export async function checkIgnoredCollisions(
  root: string,
  tip: string,
  disableRenames: boolean,
  git: Git,
): Promise<void> {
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
  const preview = await git.quiet(
    // The config is the merge-tree equivalent of `git merge -X no-renames` on Git 2.38+.
    ...(disableRenames ? ['-c', 'merge.renames=false'] : []),
    'merge-tree',
    '--write-tree',
    '--name-only',
    '-z',
    'HEAD',
    tip,
  )
  if (preview.code === 129)
    throw new KitAppsError('Git 2.38 or later is required to preview the merge for ignored files')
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

export function refuseCrossingRenames(omitted: string[], output: string) {
  const prefixes = omitted.map((name) => Buffer.from(`apps/${name}`).toString('latin1'))
  const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`)
  const fields = output.split('\0')
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const from = fields[i + 1]
    const to = fields[i + 2]
    if (prefixes.some((prefix) => under(from, prefix) !== under(to, prefix))) {
      throw new KitAppsError(
        `rename crosses an omitted Kit App prefix (incoming Kit): ${displayPath(from)} → ${displayPath(to)}; merge manually without discarding the renamed file`,
      )
    }
  }
}

export async function checkOmissionRenames(plan: Omissions, tip: string, git: Git): Promise<void> {
  for (const base of plan.bases) {
    // A scaffold copy and an intentional Product rename are indistinguishable in a Kit-based
    // diff. The merge disables rename handling on both sides, so Kit edits cannot follow copies.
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
      tip,
    )
    if (diff.code !== 0)
      throw new KitAppsError('cannot check renames across omitted Kit App prefixes')
    refuseCrossingRenames(plan.omitted, diff.out)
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
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function isRows(value: unknown): value is Rows {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLock(value: unknown): value is Lock {
  return isRows(value) && isRows(value.workspaces) && isRows(value.packages)
}

function parseLock(source: Uint8Array, label: string): Lock {
  try {
    const lock = parseJsoncStrict(strictUtf8.decode(source))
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
  omittedChoice?: (key: string) => 'ours' | 'drop' | undefined,
) {
  const result: Rows = Object.create(null)
  const keys = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])
  for (const key of keys) {
    const choice = omittedChoice?.(key)
    if (choice === 'drop') continue
    const o = rowAt(ours, key)
    const row =
      choice === 'ours' ? o : reconcileRow(unit, key, rowAt(base, key), o, rowAt(theirs, key))
    if (row !== undefined) result[key] = row
  }
  return result
}

function reconcileRow(unit: string, key: string, base: unknown, ours: unknown, theirs: unknown) {
  if (isDeepStrictEqual(ours, base)) return theirs
  if (isDeepStrictEqual(theirs, base) || isDeepStrictEqual(ours, theirs)) return ours
  throw new KitAppsError(
    `bun.lock conflict at ${unit}[${JSON.stringify(key)}]; resolve manually; merge remains open`,
  )
}

type LockInputs = { base: Uint8Array; ours: Uint8Array; theirs: Uint8Array }

const retainedPackages = (lock: Lock, omitted: Set<string>) =>
  reachable(
    lock,
    Object.keys(lock.workspaces).filter((path) => !omitted.has(path)),
    'installed',
  )

function omittedOnlyPackages(lock: Lock, omitted: Set<string>): Set<string> {
  const exclusive = reachable(lock, [...omitted], 'installed')
  for (const key of retainedPackages(lock, omitted)) exclusive.delete(key)
  return exclusive
}

function requireOmissionDeletion(base: Lock, ours: Lock, omitted: Set<string>) {
  const deletedWorkspace = [...omitted].some(
    (key) => Object.hasOwn(base.workspaces, key) && !Object.hasOwn(ours.workspaces, key),
  )
  if (deletedWorkspace) return
  const deletedPackage = Object.keys(base.packages).filter(
    (key) => !Object.hasOwn(ours.packages, key),
  )
  if (deletedPackage.length) {
    const inBase = omittedOnlyPackages(base, omitted)
    if (deletedPackage.some((key) => inBase.has(key))) return
  }
  throw new KitAppsError(
    'bun.lock conflict not caused by the omission; resolve manually; merge remains open',
  )
}

/**
 * Admit only Product-side omission pruning proven at the merge base. For each Kit add, update,
 * or delete, keep normal three-way reconciliation if a retained Kit workspace installs that
 * key at either revision; otherwise prefer the Product row and prune it if no merged workspace
 * installs it. An optional peer does not provide a row on its own.
 *
 * Verify Bun's rewrite against both the reconciled graph and the Product lock. Follow edges
 * declared in both versions, including through workspaces with changed metadata. Previously
 * resolved edges must stay resolved unless the result does not serve the optional peer. A
 * different resolution is allowed only for a changed tip row installed by the retained Kit.
 */
function planLockMerge(inputs: LockInputs, plan: Omissions) {
  const base = parseLock(inputs.base, 'merge-base')
  const ours = parseLock(inputs.ours, 'Product')
  const tip = parseLock(inputs.theirs, 'tip')
  const omitted = new Set(plan.omitted.map((name) => `apps/${name}`))
  requireOmissionDeletion(base, ours, omitted)
  return {
    base,
    ours,
    tip,
    omitted,
    baseRetained: retainedPackages(base, omitted),
    tipRetained: retainedPackages(tip, omitted),
  }
}

type LockMerge = ReturnType<typeof planLockMerge>

/**
 * An absent lock patch means the version was not installed, not that the manifest
 * declaration was deleted. Git merges those declarations; Bun projects them onto the
 * installed graph by exact package identity, not by hoisted row key.
 */
async function projectLockPatches(git: Git, lock: Lock, installedKeys: Set<string>) {
  const blob = await git.blob(':package.json')
  if (blob.code !== 0)
    throw new KitAppsError('cannot read merged package.json from the index; merge remains open')
  try {
    const manifest = parsePackageManifest(strictUtf8.decode(Buffer.from(blob.out, 'latin1')))
    if (!isRows(manifest)) throw new Error('expected an object')
    const declarations = rowAt(manifest, PATCHES)
    if (declarations === undefined) return
    if (!isRows(declarations)) throw new Error(`${PATCHES} is not an object`)
    const installed = rowIdents(lock, installedKeys)
    const patches: [string, string][] = []
    for (const [spec, path] of Object.entries(declarations)) {
      if (typeof path !== 'string')
        throw new Error(`${PATCHES}[${JSON.stringify(spec)}] is not a string`)
      if (installed.has(spec)) patches.push([spec, path])
    }
    if (patches.length) return Object.fromEntries(patches)
  } catch (error) {
    throw new KitAppsError(`cannot read merged package.json: ${String(error)}; merge remains open`)
  }
}

function mergeLock(plan: LockMerge): Lock {
  const { workspaces: baseWorkspaces, packages: basePackages, [PATCHES]: _b, ...base } = plan.base
  const { workspaces: ourWorkspaces, packages: ourPackages, [PATCHES]: _o, ...ours } = plan.ours
  const {
    workspaces: theirWorkspaces,
    packages: theirPackages,
    [PATCHES]: _t,
    ...theirs
  } = plan.tip
  const { omitted, baseRetained, tipRetained } = plan

  const packages = mergeRows('packages', basePackages, ourPackages, theirPackages, (key) =>
    baseRetained.has(key) || tipRetained.has(key) ? undefined : 'ours',
  )
  return {
    ...mergeRows('lock', base, ours, theirs),
    workspaces: mergeRows('workspaces', baseWorkspaces, ourWorkspaces, theirWorkspaces, (key) =>
      omitted.has(key) ? 'drop' : undefined,
    ),
    packages,
  }
}

function workspaceRewriteMismatch(merged: Lock, result: Lock, omitted: Set<string>) {
  for (const [path, row] of Object.entries(result.workspaces))
    if (omitted.has(path) || !isDeepStrictEqual(rowAt(merged.workspaces, path), row))
      return `workspaces[${JSON.stringify(path)}]`
  return Object.keys(merged.workspaces).find(
    (path) => !(omitted.has(path) || Object.hasOwn(result.workspaces, path)),
  )
}

function rewriteMismatch(merged: Lock, result: Lock, omitted: Set<string>): string | undefined {
  const { workspaces: _mergedWorkspaces, packages: _mergedPackages, ...mergedSettings } = merged
  const { workspaces, packages, ...settings } = result
  if (!isDeepStrictEqual(mergedSettings, settings)) return 'top-level lock settings'
  const workspace = workspaceRewriteMismatch(merged, result, omitted)
  if (workspace !== undefined) return workspace
  const retained = Object.keys(workspaces)
  const drift = resolutionMismatch(merged, result, retained, { allowOptionalPruning: false })
  if (drift !== undefined) return drift
  const reached = reachable(result, retained, 'installed')
  // Every retained edge still reaches the same row, possibly rekeyed; that proves only
  // omitted or orphaned resolutions were removed. Refuse any additional unreferenced row.
  const orphan = Object.keys(packages).find((key) => !reached.has(key))
  return orphan === undefined ? undefined : `unreachable package ${orphan}`
}

function productResolutionMismatch(plan: LockMerge, result: Lock) {
  const { base, ours, tip, tipRetained } = plan
  const workspaces = Object.keys(result.workspaces).filter((path) =>
    Object.hasOwn(ours.workspaces, path),
  )
  return resolutionMismatch(ours, result, workspaces, {
    allowOptionalPruning: false,
    product: {
      acceptsIncoming(key, row) {
        const incoming = rowAt(tip.packages, key)
        return (
          tipRetained.has(key) &&
          !isDeepStrictEqual(rowAt(base.packages, key), incoming) &&
          isDeepStrictEqual(incoming, row)
        )
      },
    },
  })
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
  const lockPlan = planLockMerge(inputs, plan)
  const merged = mergeLock(lockPlan)
  // Ordinary Bun installs can keep orphaned rows when the manifests already match.
  const reached = reachable(merged, Object.keys(merged.workspaces), 'installed')
  for (const key of Object.keys(merged.packages)) if (!reached.has(key)) delete merged.packages[key]
  const patches = await projectLockPatches(git, merged, reached)
  if (patches) merged[PATCHES] = patches
  const conflict = readFileSync(path)
  let verified = false
  try {
    // An ordinary offline install keeps valid retained hoisting where lockfile-only can
    // normalize it. Scripts stay disabled and the unmerged index is untouched until verified.
    writeFileSync(path, `${JSON.stringify(merged, null, 2)}\n`)
    if ((await rewrite()).code !== 0) {
      throw new KitAppsError(
        'offline bun.lock pruning failed; warm the Bun cache or resolve the lock manually; merge remains open',
      )
    }
    const result = parseLock(readFileSync(path), 'offline rewritten')
    const mismatch =
      rewriteMismatch(merged, result, lockPlan.omitted) ??
      productResolutionMismatch(lockPlan, result)
    if (mismatch !== undefined)
      throw new KitAppsError(
        `offline bun.lock rewrite did not preserve retained rows, resolutions, or settings (${mismatch}); merge remains open`,
      )
    verified = true
  } finally {
    if (!verified) writeFileSync(path, conflict)
  }
  if ((await git.write('add', '--', lockFile)).code !== 0)
    throw new KitAppsError('could not stage the resolved bun.lock; merge remains open')
  console.log(
    'resolved bun.lock conflict: kept omitted Kit App rows deleted and merged independent lock changes',
  )
}
