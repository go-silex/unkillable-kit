import { parseJsoncStrict } from './jsonc-strict.ts'

/**
 * ADR-0027 open point 4: a Product keeps the inherited bun.lock rows of the Kit Apps it omits,
 * and any non-frozen Bun install prunes them. The lock-ranges stability probe tolerates exactly
 * that pruning: the install removes the omitted workspaces the candidate still holds and keeps
 * every other workspace row and top-level key, except the `patchedDependencies` entry of a
 * package version only the omitted workspaces reached, which Bun drops with that version's row;
 * every remaining workspace resolves every
 * dependency, transitively, to the same package rows as before (Bun may re-hoist a package the
 * omitted workspaces shared, drop an optional or peer resolution to a row it prunes, and clear
 * the `unresolved` marker of an optional dependency it no longer sees); the candidate holds no
 * row that no workspace reaches and the result none that no remaining workspace reaches; each
 * pruned workspace row, each patch entry and each row the install discards from the omitted
 * workspaces is one the inherited Kit lock holds. A lock already without these rows needs no
 * tolerance.
 */

export type LockOmission = {
  /** `apps/<name>` workspace keys of the omitted Kit Apps. */
  paths: string[]
  /** The text of bun.lock at the inherited Kit commit. */
  inheritedLock: () => string
}

type Lock = Record<string, unknown> & {
  workspaces: Record<string, unknown>
  packages: Record<string, unknown>
}

// Bun may leave an optional or peer edge unresolved; a required edge always resolves.
const OPTIONAL_SECTIONS = ['optionalDependencies', 'peerDependencies']
const SECTIONS = [...OPTIONAL_SECTIONS, 'dependencies', 'devDependencies']
const WORKSPACE_LINK = /^(?:@[^/@]+\/)?[^@/]+@workspace:(.*)$/
const WORKSPACE = 'workspace:'
const PACKAGE = 'package:'
/** Edge label of a workspace's own link row, and of a link row's workspace. */
const LINK = '\0link'
const DIFFERS =
  'differs from the inherited Kit lock; a Product never edits the rows of an omitted Kit App (bun install prunes them)'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseLockRows(text: string): Lock {
  const value: unknown = parseJsoncStrict(text)
  if (!(isRecord(value) && isRecord(value.workspaces) && isRecord(value.packages)))
    throw new Error('bun.lock must hold workspaces and packages objects')
  return { ...value, workspaces: value.workspaces, packages: value.packages }
}

/** Package names along a lock key: `@a/b/c/@d/e` → [`@a/b`, `c`, `@d/e`]. */
function nameSegments(key: string): string[] {
  const parts = key.split('/')
  const names: string[] = []
  for (let index = 0; index < parts.length; index++)
    names.push(parts[index].startsWith('@') ? `${parts[index]}/${parts[++index]}` : parts[index])
  return names
}

/** Bun resolves a dependency from the innermost nesting scope outwards, then hoisted. */
function resolveKey(lock: Lock, scope: string[], dep: string): string | undefined {
  for (let depth = scope.length; depth >= 0; depth--) {
    const key = [...scope.slice(0, depth), dep].join('/')
    if (Object.hasOwn(lock.packages, key)) return key
  }
  return undefined
}

type Edge = { target?: string; optional: boolean; peer?: 'required' | 'optional' }
type Edges = Map<string, Edge>

function dependencyEdges(lock: Lock, scope: string[], holder: unknown, edges: Edges): Edges {
  if (!isRecord(holder)) return edges
  const unresolved = Array.isArray(holder.unresolved) ? holder.unresolved : []
  const optionalPeers = Array.isArray(holder.optionalPeers) ? holder.optionalPeers : []
  for (const section of SECTIONS) {
    const deps = holder[section]
    if (!isRecord(deps)) continue
    for (const dep of Object.keys(deps))
      edges.set(dep, dependencyEdge(lock, scope, section, dep, unresolved, optionalPeers))
  }
  return edges
}

function dependencyEdge(
  lock: Lock,
  scope: string[],
  section: string,
  dep: string,
  unresolved: unknown[],
  optionalPeers: unknown[],
): Edge {
  const cleared = section === 'optionalDependencies' && unresolved.includes(dep)
  const key = cleared ? undefined : resolveKey(lock, scope, dep)
  return {
    target: key === undefined ? undefined : PACKAGE + key,
    optional: OPTIONAL_SECTIONS.includes(section),
    peer:
      section === 'peerDependencies'
        ? optionalPeers.includes(dep)
          ? 'optional'
          : 'required'
        : undefined,
  }
}

const link = (target?: string): Edges => new Map([[LINK, { target, optional: false }]])

/** A node's resolved edges by label: each dependency name, plus the link between a workspace and its row. */
function edgesOf(lock: Lock, node: string): Edges {
  if (node.startsWith(WORKSPACE)) {
    const path = node.slice(WORKSPACE.length)
    const row = lock.workspaces[path]
    const name = isRecord(row) && typeof row.name === 'string' && path !== '' ? row.name : undefined
    if (name === undefined) return dependencyEdges(lock, [], row, new Map())
    const target = Object.hasOwn(lock.packages, name) ? PACKAGE + name : undefined
    return dependencyEdges(lock, [name], row, link(target))
  }
  const key = node.slice(PACKAGE.length)
  const entry = lock.packages[key]
  if (!Array.isArray(entry)) return new Map()
  const workspace = typeof entry[0] === 'string' ? WORKSPACE_LINK.exec(entry[0]) : null
  if (workspace) return link(WORKSPACE + workspace[1])
  return dependencyEdges(lock, nameSegments(key), entry.slice(1).find(isRecord), new Map())
}

/** `installed` ignores optional peer requests; `served` counts only non-peer providers. */
export function reachable(
  lock: Lock,
  workspaces: string[],
  mode: 'all' | 'installed' | 'served' = 'all',
) {
  const seen = new Set<string>()
  const packages = new Set<string>()
  const pending = workspaces.map((path) => WORKSPACE + path)
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (seen.has(node)) continue
    seen.add(node)
    for (const { target, peer } of edgesOf(lock, node).values()) {
      if (!target || (peer === 'optional' && mode !== 'all')) continue
      pending.push(target)
      if ((!peer || mode !== 'served') && target.startsWith(PACKAGE))
        packages.add(target.slice(PACKAGE.length))
    }
  }
  return packages
}

/** A row without the `unresolved` marker; `markerMismatch` judges the marker on its own. */
function comparable(entry: unknown): unknown {
  if (!Array.isArray(entry)) return entry
  return entry.map((item) => {
    if (!(isRecord(item) && Object.hasOwn(item, 'unresolved'))) return item
    const { unresolved: _cleared, ...rest } = item
    return rest
  })
}

const rowInfo = (entry: unknown) =>
  Array.isArray(entry) ? entry.slice(1).find(isRecord) : undefined

function unresolvedNames(entry: unknown): string[] {
  const names = rowInfo(entry)?.unresolved
  return Array.isArray(names)
    ? names.filter((name): name is string => typeof name === 'string')
    : []
}

/** An optional dependency of the row whose only visible candidate the install pruned. */
function prunedOptional(
  before: Lock,
  after: Lock,
  [key, afterKey]: [string, string],
  name: string,
) {
  const optional = rowInfo(before.packages[key])?.optionalDependencies
  return (
    isRecord(optional) &&
    Object.hasOwn(optional, name) &&
    resolveKey(before, nameSegments(key), name) !== undefined &&
    resolveKey(after, nameSegments(afterKey), name) === undefined
  )
}

/**
 * Bun drops the `unresolved` marker of an optional dependency once it prunes the row of that name
 * the holder saw; any other marker change is drift.
 */
function markerMismatch(before: Lock, after: Lock, key: string, afterKey: string) {
  const prior = unresolvedNames(before.packages[key])
  const next = unresolvedNames(after.packages[afterKey])
  const added = next.find((name) => !prior.includes(name))
  if (added !== undefined) return `package ${key} now lists ${added} as unresolved`
  const dropped = prior.find(
    (name) => !(next.includes(name) || prunedOptional(before, after, [key, afterKey], name)),
  )
  return dropped === undefined
    ? undefined
    : `package ${key} no longer lists ${dropped} as unresolved`
}

function nodeMismatch(before: Lock, after: Lock, from: string, to: string): string | undefined {
  if (from.startsWith(WORKSPACE) || to.startsWith(WORKSPACE))
    return from === to ? undefined : `${from.slice(WORKSPACE.length)} links elsewhere`
  const key = from.slice(PACKAGE.length)
  const afterKey = to.slice(PACKAGE.length)
  return Bun.deepEquals(
    comparable(before.packages[key]),
    comparable(after.packages[afterKey]),
    true,
  )
    ? markerMismatch(before, after, key, afterKey)
    : `package ${key} no longer resolves to the same row`
}

function edgeMismatch(
  after: Lock,
  from: string,
  label: string,
  allowOptionalPruning: boolean,
  prior?: Edge,
  next?: Edge,
) {
  const target = prior?.target
  if ((target === undefined) === (next?.target === undefined)) return
  // The install leaves an optional or peer edge unresolved once it prunes the row it reached.
  if (
    allowOptionalPruning &&
    target &&
    prior?.optional &&
    !Object.hasOwn(after.packages, target.slice(PACKAGE.length))
  )
    return
  const what = label === LINK ? 'its link' : label
  return `${from.replace(/^[^:]+:/, '')}: ${what} ${target ? 'no longer resolves' : 'now resolves'}`
}

type ProductResolutionGuard = {
  acceptsIncoming: (key: string, row: unknown) => boolean
}

type ResolutionOptions = {
  allowOptionalPruning?: boolean
  /** Check only existing Product resolutions; permit changes only to authorized incoming rows. */
  product?: ProductResolutionGuard
}

function resolutionNodeMismatch(
  before: Lock,
  after: Lock,
  from: string,
  to: string,
  options: ResolutionOptions,
) {
  // Product roots start at the same path. A relocated workspace pair is reached only
  // through an authorized package link; compare its dependency edges, not its paths.
  if (options.product && from.startsWith(WORKSPACE) && to.startsWith(WORKSPACE)) return
  const mismatch = nodeMismatch(before, after, from, to)
  if (!(mismatch && to.startsWith(PACKAGE))) return mismatch
  const key = to.slice(PACKAGE.length)
  return options.product?.acceptsIncoming(key, after.packages[key]) ? undefined : mismatch
}

function compareExistingEdge(prior: Edge | undefined, next: Edge | undefined, served: Set<string>) {
  if (!(prior?.target && next)) return false
  if (next.peer !== 'optional') return true
  return next.target !== undefined && served.has(next.target.slice(PACKAGE.length))
}
function followEdges(
  before: Lock,
  after: Lock,
  [from, to]: [string, string],
  pending: [string, string][],
  { allowOptionalPruning = true, product }: ResolutionOptions,
  served: Set<string> | undefined,
) {
  const prior = edgesOf(before, from)
  const next = edgesOf(after, to)
  const labels = product ? prior.keys() : new Set([...prior.keys(), ...next.keys()])
  for (const label of labels) {
    const priorEdge = prior.get(label)
    const nextEdge = next.get(label)
    if (served && !compareExistingEdge(priorEdge, nextEdge, served)) continue
    const error = edgeMismatch(after, from, label, allowOptionalPruning, priorEdge, nextEdge)
    if (error) return error
    if (priorEdge?.target && nextEdge?.target) pending.push([priorEdge.target, nextEdge.target])
  }
}

/** Whether `after` preserves the selected workspace resolutions from `before`. */
export function resolutionMismatch(
  before: Lock,
  after: Lock,
  workspaces: string[],
  options: ResolutionOptions = {},
) {
  const seen = new Set<string>()
  const served = options.product && reachable(after, Object.keys(after.workspaces), 'served')
  const pending = workspaces.map<[string, string]>((path) => [WORKSPACE + path, WORKSPACE + path])
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [from, to] = pair
    if (seen.has(`${from}\0${to}`)) continue
    seen.add(`${from}\0${to}`)
    const mismatch = resolutionNodeMismatch(before, after, from, to, options)
    if (mismatch) return mismatch
    const edge = followEdges(before, after, pair, pending, options, served)
    if (edge) return edge
  }
}

export const PATCHES = 'patchedDependencies'

/** The `name@version` identity, the first item of each row, that `patchedDependencies` keys use. */
export function rowIdents(lock: Lock, keys: Iterable<string>) {
  const idents = new Set<unknown>()
  for (const key of keys) {
    const entry = lock.packages[key]
    if (Array.isArray(entry)) idents.add(entry[0])
  }
  return idents
}

/**
 * Bun keeps a `patchedDependencies` entry only while some workspace installs the version it
 * names. The install may drop an entry only if an omitted workspace installed the version,
 * no kept workspace installed it, no row of that version remains after the install, and the
 * inherited Kit lock holds the same value. Optional peer requests alone do not install a version.
 */
function patchMismatch(
  before: Lock,
  after: Lock,
  pruned: string[],
  omission: LockOmission,
): string | undefined {
  const changed = `top-level ${PATCHES} changed`
  const prior = before[PATCHES] ?? {}
  const next = after[PATCHES] ?? {}
  if (!(isRecord(prior) && isRecord(next))) return changed
  const unchanged = Object.entries(next).every(
    ([spec, value]) => Object.hasOwn(prior, spec) && Bun.deepEquals(prior[spec], value, true),
  )
  if (!unchanged) return changed
  const dropped = Object.keys(prior).filter((spec) => !Object.hasOwn(next, spec))
  if (dropped.length === 0) return undefined
  const kept = Object.keys(before.workspaces).filter((path) => !pruned.includes(path))
  const fromOmitted = rowIdents(before, reachable(before, pruned, 'installed'))
  const fromKept = rowIdents(before, reachable(before, kept, 'installed'))
  const installed = rowIdents(after, Object.keys(after.packages))
  const inherited = parseLockRows(omission.inheritedLock())[PATCHES]
  for (const spec of dropped) {
    if (!fromOmitted.has(spec) || fromKept.has(spec) || installed.has(spec))
      return `${changed}: ${spec} dropped, but not only omitted Kit Apps install it`
    if (!(isRecord(inherited) && Bun.deepEquals(inherited[spec], prior[spec], true)))
      return `${PATCHES} ${spec} ${DIFFERS}`
  }
  return undefined
}

function topLevelMismatch(
  before: Lock,
  after: Lock,
  pruned: string[],
  omission: LockOmission,
): string | undefined {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const key of keys) {
    if (key === 'workspaces' || key === 'packages') continue
    if (key === PATCHES) {
      const mismatch = patchMismatch(before, after, pruned, omission)
      if (mismatch) return mismatch
    } else if (!Bun.deepEquals(before[key], after[key], true)) return `top-level ${key} changed`
  }
  return undefined
}

function workspaceMismatch(before: Lock, after: Lock, pruned: string[]): string | undefined {
  for (const [path, row] of Object.entries(after.workspaces)) {
    if (pruned.includes(path)) return `workspace ${path} kept`
    if (!Bun.deepEquals(before.workspaces[path], row, true)) return `workspace ${path} changed`
  }
  const lost = Object.keys(before.workspaces).find(
    (path) => !(pruned.includes(path) || Object.hasOwn(after.workspaces, path)),
  )
  return lost === undefined ? undefined : `workspace ${lost} removed`
}

function unreachableRow(lock: Lock, what: string): string | undefined {
  const reached = reachable(lock, Object.keys(lock.workspaces))
  const row = Object.keys(lock.packages).find((key) => !reached.has(key))
  return row === undefined ? undefined : `package ${row} ${what}`
}

const rowSet = (rows: Iterable<unknown>, read: (row: unknown) => unknown = (row) => row) =>
  new Set([...rows].map((row) => JSON.stringify(read(row))))

/**
 * The pruned workspace rows, and every row the omitted workspaces reach that the install
 * discards (its link row included), are rows of the inherited Kit lock, wherever it keys them.
 */
function inheritedMismatch(before: Lock, after: Lock, pruned: string[], omission: LockOmission) {
  const inherited = parseLockRows(omission.inheritedLock())
  const edited = pruned.find(
    (path) => !Bun.deepEquals(before.workspaces[path], inherited.workspaces[path], true),
  )
  if (edited !== undefined) return `workspace ${edited} ${DIFFERS}`
  const kept = rowSet(Object.values(after.packages), comparable)
  const known = rowSet(Object.values(inherited.packages))
  const row = [...reachable(before, pruned)].find((key) => {
    const entry = before.packages[key]
    return !(kept.has(JSON.stringify(comparable(entry))) || known.has(JSON.stringify(entry)))
  })
  return row === undefined ? undefined : `package ${row} ${DIFFERS}`
}

/**
 * Why the install's rewrite of the candidate lock is not exactly the pruning of the omitted Kit
 * Apps; undefined when it is. Rows compare as data: like the unchanged probe, the verdict is
 * Bun's resolution, not the layout of the text.
 */
export function omissionPruningMismatch(
  beforeText: string,
  afterText: string,
  omission: LockOmission,
): string | undefined {
  const before = parseLockRows(beforeText)
  const after = parseLockRows(afterText)
  const pruned = omission.paths.filter((path) => Object.hasOwn(before.workspaces, path))
  if (pruned.length === 0) return 'no omitted Kit App row to prune'
  const kept = Object.keys(before.workspaces).filter((path) => !pruned.includes(path))
  return (
    topLevelMismatch(before, after, pruned, omission) ??
    workspaceMismatch(before, after, pruned) ??
    unreachableRow(before, 'is reachable from no workspace') ??
    unreachableRow(after, 'added') ??
    resolutionMismatch(before, after, kept) ??
    inheritedMismatch(before, after, pruned, omission)
  )
}
