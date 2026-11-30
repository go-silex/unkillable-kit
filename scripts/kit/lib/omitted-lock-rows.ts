import { parseJsoncStrict } from './jsonc-strict.ts'

/**
 * ADR-0027 open point 4: a Product keeps the inherited bun.lock rows of the Kit Apps it omits,
 * and any non-frozen Bun install prunes them. The lock-ranges stability probe tolerates exactly
 * that pruning: the install removes the omitted workspaces the candidate still holds and keeps
 * every other workspace row and top-level key; every remaining workspace resolves every
 * dependency, transitively, to the same package rows as before (Bun may re-hoist a package the
 * omitted workspaces shared); the candidate holds no row that no workspace reaches and the
 * result none that no remaining workspace reaches; each pruned workspace row is the one the
 * inherited Kit lock holds. A lock already without these rows needs no tolerance.
 */

export type LockOmission = {
  /** `apps/<name>` workspace keys of the omitted Kit Apps. */
  paths: string[]
  /** The `workspaces` rows of bun.lock at the inherited Kit commit. */
  inheritedWorkspaces: () => Record<string, unknown>
}

type Lock = Record<string, unknown> & {
  workspaces: Record<string, unknown>
  packages: Record<string, unknown>
}

const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
const WORKSPACE_LINK = /^(?:@[^/@]+\/)?[^@/]+@workspace:(.*)$/
const WORKSPACE = 'workspace:'
const PACKAGE = 'package:'
/** Edge label of a workspace's own link row, and of a link row's workspace. */
const LINK = '\0link'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseLockRows(text: string): Lock {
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

function dependencyNames(holder: unknown): string[] {
  if (!isRecord(holder)) return []
  return SECTIONS.flatMap((section) => {
    const deps = holder[section]
    return isRecord(deps) ? Object.keys(deps) : []
  })
}

/** Bun resolves a dependency from the innermost nesting scope outwards, then hoisted. */
function resolveKey(lock: Lock, scope: string[], dep: string): string | undefined {
  for (let depth = scope.length; depth >= 0; depth--) {
    const key = [...scope.slice(0, depth), dep].join('/')
    if (Object.hasOwn(lock.packages, key)) return key
  }
  return undefined
}

type Edges = Map<string, string | undefined>

function dependencyEdges(lock: Lock, scope: string[], holder: unknown, edges: Edges): Edges {
  for (const dep of dependencyNames(holder)) {
    const key = resolveKey(lock, scope, dep)
    edges.set(dep, key === undefined ? undefined : PACKAGE + key)
  }
  return edges
}

/** A node's resolved edges by label: each dependency name, plus the link between a workspace and its row. */
function edgesOf(lock: Lock, node: string): Edges {
  if (node.startsWith(WORKSPACE)) {
    const path = node.slice(WORKSPACE.length)
    const row = lock.workspaces[path]
    const name = isRecord(row) && typeof row.name === 'string' && path !== '' ? row.name : undefined
    if (name === undefined) return dependencyEdges(lock, [], row, new Map())
    const link = Object.hasOwn(lock.packages, name) ? PACKAGE + name : undefined
    return dependencyEdges(lock, [name], row, new Map([[LINK, link]]))
  }
  const key = node.slice(PACKAGE.length)
  const entry = lock.packages[key]
  if (!Array.isArray(entry)) return new Map()
  const link = typeof entry[0] === 'string' ? WORKSPACE_LINK.exec(entry[0]) : null
  if (link) return new Map([[LINK, WORKSPACE + link[1]]])
  return dependencyEdges(lock, nameSegments(key), entry.slice(1).find(isRecord), new Map())
}

/** Every packages key the given workspaces reach, transitively. */
function reachable(lock: Lock, workspaces: string[]): Set<string> {
  const seen = new Set<string>()
  const pending = workspaces.map((path) => WORKSPACE + path)
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (seen.has(node)) continue
    seen.add(node)
    for (const target of edgesOf(lock, node).values()) if (target) pending.push(target)
  }
  const keys = [...seen].filter((node) => node.startsWith(PACKAGE))
  return new Set(keys.map((node) => node.slice(PACKAGE.length)))
}

function nodeMismatch(before: Lock, after: Lock, from: string, to: string): string | undefined {
  if (from.startsWith(WORKSPACE) || to.startsWith(WORKSPACE))
    return from === to ? undefined : `${from.slice(WORKSPACE.length)} links elsewhere`
  const key = from.slice(PACKAGE.length)
  const entry = after.packages[to.slice(PACKAGE.length)]
  return Bun.deepEquals(before.packages[key], entry, true)
    ? undefined
    : `package ${key} no longer resolves to the same row`
}

function edgeMismatch(from: string, label: string, target?: string, other?: string) {
  if ((target === undefined) === (other === undefined)) return
  const what = label === LINK ? 'its link' : label
  return `${from.replace(/^[^:]+:/, '')}: ${what} ${target ? 'no longer resolves' : 'now resolves'}`
}

/** Whether `after` resolves every dependency of the given workspaces as `before` does. */
function resolutionMismatch(before: Lock, after: Lock, workspaces: string[]) {
  const seen = new Set<string>()
  const pending = workspaces.map((path) => [WORKSPACE + path, WORKSPACE + path])
  for (let pair = pending.pop(); pair !== undefined; pair = pending.pop()) {
    const [from, to] = pair
    if (seen.has(`${from}\0${to}`)) continue
    seen.add(`${from}\0${to}`)
    const mismatch = nodeMismatch(before, after, from, to)
    if (mismatch) return mismatch
    const next = edgesOf(after, to)
    for (const [label, target] of edgesOf(before, from)) {
      const other = next.get(label)
      const edge = edgeMismatch(from, label, target, other)
      if (edge) return edge
      if (target && other) pending.push([target, other])
    }
  }
}

function topLevelMismatch(before: Lock, after: Lock): string | undefined {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const key of keys) {
    if (key === 'workspaces' || key === 'packages') continue
    if (!Bun.deepEquals(before[key], after[key], true)) return `top-level ${key} changed`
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

function inheritedMismatch(before: Lock, pruned: string[], omission: LockOmission) {
  const inherited = omission.inheritedWorkspaces()
  const edited = pruned.find(
    (path) => !Bun.deepEquals(before.workspaces[path], inherited[path], true),
  )
  return edited === undefined
    ? undefined
    : `workspace ${edited} differs from the inherited Kit lock; a Product never edits the rows of an omitted Kit App`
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
    topLevelMismatch(before, after) ??
    workspaceMismatch(before, after, pruned) ??
    unreachableRow(before, 'is reachable from no workspace') ??
    unreachableRow(after, 'added') ??
    resolutionMismatch(before, after, kept) ??
    inheritedMismatch(before, pruned, omission)
  )
}
