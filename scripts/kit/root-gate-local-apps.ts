import { posix } from 'node:path'
import {
  type AppManifest,
  checkRootOverrides,
  loadAppManifests,
  type Result,
} from './root-gate-local-manifests'

const PATH_PROTOCOLS = ['file:', 'link:', 'portal:'] as const

type AppIndex = { byName: Map<string, string>; appSet: Set<string> }

export type ProductAppSelection =
  | { kind: 'subset'; workspaces: string[] }
  | { kind: 'all'; reason: string }

function appForPath(path: string, appSet: Set<string>): string | undefined {
  const parts = path.split('/')
  if (parts.length < 2 || parts[0] !== 'apps') return undefined
  const candidate = `apps/${parts[1]}`
  return appSet.has(candidate) ? candidate : undefined
}

function extractPkgSpec(spec: string, prefix: 'npm:' | 'workspace:'): string | undefined {
  if (!spec.startsWith(prefix)) return undefined
  const rest = spec.slice(prefix.length)
  if (!rest) return undefined
  if (prefix === 'workspace:') {
    const match = rest.match(/^(@[^@/]+\/[^@/]+|[A-Za-z0-9._-]+)@/)
    return match ? match[1] : undefined
  }
  const slash = rest.startsWith('@') ? rest.indexOf('/') : -1
  const at = rest.indexOf('@', slash > 0 ? slash + 1 : 0)
  return (at >= 0 ? rest.slice(0, at) : rest) || undefined
}

function extractPathTarget(spec: string): string | undefined {
  for (const proto of PATH_PROTOCOLS) {
    if (spec.startsWith(proto)) return spec.slice(proto.length)
  }
  if (!spec.startsWith('workspace:')) return /^(?:\.{1,2}\/|\/)/.test(spec) ? spec : undefined
  const target = spec.slice('workspace:'.length)
  // A slash is also part of a scoped workspace alias, not a path in that case.
  return target.includes('/') && !target.startsWith('@') ? target : undefined
}

function resolveRelApp(
  consumer: string,
  target: string,
  appSet: Set<string>,
): Result<string | undefined> {
  if (!target || target.startsWith('/') || target.startsWith('~') || target.includes('\0'))
    return { ok: false, reason: `ambiguous path dependency in ${consumer}: ${target}` }
  const resolved = posix.normalize(posix.join(consumer, target))
  if (resolved === '..' || resolved.startsWith('../'))
    return { ok: false, reason: `relative dependency escapes repo in ${consumer}: ${target}` }
  return { ok: true, value: appForPath(resolved, appSet) }
}

function matchPkgRef(ref: string, byName: Map<string, string>): string | undefined {
  const exact = byName.get(ref)
  if (exact) return exact
  for (const [name, app] of byName) {
    if (ref.startsWith(`${name}/`)) return app
  }
  return undefined
}

function resolveSpec(directory: string, spec: string, index: AppIndex): Result<string | undefined> {
  const name = extractPkgSpec(spec, 'npm:') ?? extractPkgSpec(spec, 'workspace:')
  if (name) return { ok: true, value: index.byName.get(name) }
  const path = extractPathTarget(spec)
  return path === undefined
    ? { ok: true, value: undefined }
    : resolveRelApp(directory, path, index.appSet)
}

function addResolvedDep(
  consumer: string,
  [name, spec]: [string, string],
  index: AppIndex,
  targets: Set<string>,
): string | undefined {
  const named = index.byName.get(name)
  if (named) targets.add(named)
  const resolved = resolveSpec(consumer, spec, index)
  if (!resolved.ok) return resolved.reason
  if (resolved.value) targets.add(resolved.value)
  return undefined
}

function addImportLeaf(
  consumer: string,
  leaf: string,
  index: AppIndex,
  targets: Set<string>,
): string | undefined {
  if (!(leaf.startsWith('./') || leaf.startsWith('../'))) {
    const target = matchPkgRef(leaf, index.byName)
    if (target) targets.add(target)
    return undefined
  }
  const resolved = resolveRelApp(consumer, leaf, index.appSet)
  if (!resolved.ok) return resolved.reason
  if (resolved.value) targets.add(resolved.value)
  return undefined
}

function collectTargets(
  consumer: string,
  manifest: AppManifest,
  index: AppIndex,
): Result<Set<string>> {
  const targets = new Set<string>()
  for (const entry of manifest.depEntries) {
    const err = addResolvedDep(consumer, entry, index, targets)
    if (err) return { ok: false, reason: err }
  }
  for (const name of manifest.bundled) {
    const target = index.byName.get(name)
    if (target) targets.add(target)
  }
  for (const leaf of manifest.imports) {
    const err = addImportLeaf(consumer, leaf, index, targets)
    if (err) return { ok: false, reason: err }
  }
  targets.delete(consumer)
  return { ok: true, value: targets }
}

function resolveOverride(value: string, index: AppIndex): Result<string | undefined> {
  const named = matchPkgRef(value, index.byName)
  return named ? { ok: true, value: named } : resolveSpec('.', value, index)
}

function classifyPaths(paths: Iterable<string>, appSet: Set<string>): Result<Set<string>> {
  const touched = new Set<string>()
  for (const path of paths) {
    const app = appForPath(path, appSet)
    if (!app) return { ok: false, reason: `non-App Product path: ${path}` }
    if (path === `${app}/package.json`)
      return { ok: false, reason: `Product App manifest changed: ${path}` }
    touched.add(app)
  }
  return touched.size
    ? { ok: true, value: touched }
    : { ok: false, reason: 'no touched Product App' }
}

function buildDependents(
  manifests: Map<string, AppManifest>,
  index: AppIndex,
): Result<Map<string, Set<string>>> {
  const dependents = new Map<string, Set<string>>()
  for (const [consumer, manifest] of manifests) {
    const targets = collectTargets(consumer, manifest, index)
    if (!targets.ok) return targets
    for (const target of targets.value) {
      const consumers = dependents.get(target) ?? new Set<string>()
      consumers.add(consumer)
      dependents.set(target, consumers)
    }
  }
  return { ok: true, value: dependents }
}

export function selectTouchedProductApps(
  root: string,
  head: string,
  apps: string[],
  paths: Iterable<string>,
): ProductAppSelection {
  const appSet = new Set(apps)
  const classified = classifyPaths(paths, appSet)
  if (!classified.ok) return { kind: 'all', reason: classified.reason }
  if (apps.length <= 1) return { kind: 'subset', workspaces: [...apps] }
  const loaded = loadAppManifests(root, head, apps)
  if (!loaded.ok) return { kind: 'all', reason: loaded.reason }
  const index: AppIndex = { byName: loaded.value.byName, appSet }
  const overrideReason = checkRootOverrides(root, head, (token) => resolveOverride(token, index))
  if (overrideReason) return { kind: 'all', reason: overrideReason }
  const graph = buildDependents(loaded.value.manifests, index)
  if (!graph.ok) return { kind: 'all', reason: graph.reason }
  const selected = new Set<string>(classified.value)
  const queue = [...classified.value]
  while (queue.length) {
    for (const consumer of graph.value.get(queue.shift() as string) ?? []) {
      if (selected.has(consumer)) continue
      selected.add(consumer)
      queue.push(consumer)
    }
  }
  return { kind: 'subset', workspaces: apps.filter((app) => selected.has(app)) }
}
