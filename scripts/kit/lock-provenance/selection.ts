import type { Base } from './base'
import { type Dict, splitId, version } from './input'
import { canonical, parentPath } from './metadata'
import { checkNpmrc, type Policy, sourceListed } from './policy'
import { effectiveRegistry, type npmSettings, scopedRegistries } from './registry-settings'

export type Registry = { url: string; authorization?: string; variable?: string }
export type Row = {
  key: string
  id: string
  name: string
  url: string
  spec: string
  info: Dict
  integrity: string
  registry: Registry
}

function registryTuples(packages: Dict, policy: Policy) {
  return Object.entries(packages).flatMap(([key, tuple]) => {
    if (!Array.isArray(tuple) || tuple.length !== 4 || typeof tuple[0] !== 'string') return []
    const [id, url, info, integrity] = tuple as [string, string, Dict, string]
    const parsed = splitId(id)
    if (!(parsed && version.test(parsed.spec)) || sourceListed(policy, id, url, integrity))
      return []
    return [{ key, id, url, info, integrity, ...parsed }]
  })
}

function identity(registry: string, row: Omit<Row, 'registry'>) {
  return canonical([registry, row.id, row.url, row.info, row.integrity])
}

function knownRowsAtBase({ packages, npmrc, policy }: Base) {
  const rows = new Set<string>()
  const paths = new Map<string, string>()
  const ids = new Set<string>()
  if (!packages) return { rows, paths, ids }
  for (const row of Object.values(packages)) {
    if (Array.isArray(row) && typeof row[0] === 'string') ids.add(row[0])
  }
  if (!policy || npmrc === undefined) return { rows, paths, ids }
  let scopes: Map<string, string>
  try {
    checkNpmrc(npmrc, policy)
    scopes = scopedRegistries(npmrc)
  } catch {
    // Unknown base registry bindings cannot establish equality.
    return { rows, paths, ids }
  }
  for (const row of registryTuples(packages, policy)) {
    if (typeof row.url !== 'string') continue
    const value = identity(effectiveRegistry(scopes, row.name), row)
    rows.add(value)
    paths.set(row.key, value)
  }
  return { rows, paths, ids }
}

export function registryRows(
  packages: Dict,
  base: Base,
  policy: Policy,
  npm: ReturnType<typeof npmSettings>,
) {
  const known = knownRowsAtBase(base)
  const currentByPath = new Map<string, string>()
  const rows = new Map<string, Row>()
  for (const row of registryTuples(packages, policy)) {
    const registry = npm.registry(row.name)
    rows.set(row.key, { ...row, registry })
    currentByPath.set(row.key, identity(registry.url, row))
  }
  const changed: Row[] = []
  const bundles: Row[] = []
  for (const row of rows.values()) {
    const value = currentByPath.get(row.key)!
    if (!known.rows.has(value)) changed.push(row)
    // Bun 1.4.5 bun.lock.rs:2325–2357, 3463–3484 ties the marker to the
    // direct parent edge. A known tuple can be missing the marker at a new placement.
    const parent = parentPath(row.key)
    if (
      parent
        ? known.paths.get(row.key) !== value ||
          currentByPath.get(parent) !== known.paths.get(parent) ||
          (!currentByPath.has(parent) &&
            canonical(packages[parent]) !== canonical(base.packages?.[parent]))
        : Object.hasOwn(row.info, 'bundled')
    ) {
      bundles.push(row)
    }
  }
  return { rows, changed, bundles, knownIds: known.ids }
}
