import type { Base } from './base'
import { type Dict, splitId, version } from './input'
import { canonical, parentPath } from './metadata'
import { type Policy, sourceListed } from './policy'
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
  if (!policy) return { rows, paths, ids }
  let scopes: Map<string, string>
  try {
    scopes = scopedRegistries(npmrc ?? '')
  } catch {
    // Unknown base registry bindings cannot establish equality.
    return { rows, paths, ids }
  }
  for (const row of registryTuples(packages, policy)) {
    if (typeof row.url !== 'string') continue
    const registry = effectiveRegistry(policy, scopes, row.name, row.url)
    if (!registry) continue
    const value = identity(registry, row)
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
    const registry = npm.registry(row.name, row.url)
    if (!registry) continue // The offline check has already refused unknown explicit sources.
    rows.set(row.key, { ...row, registry })
    currentByPath.set(row.key, identity(registry.url, row))
  }
  const changed = [...rows.values()].filter((row) => {
    if (!known.rows.has(currentByPath.get(row.key)!)) return true
    if (row.info.bundled !== true) return false
    const parent = parentPath(row.key)
    return !currentByPath.has(parent) || currentByPath.get(parent) !== known.paths.get(parent)
  })
  return { rows, changed, knownIds: known.ids }
}
