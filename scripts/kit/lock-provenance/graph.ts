import { type Dict, isRange, nameShape, names, record, splitId, version } from './input'
import { parentPath } from './metadata'
import { type Policy, scopeSourceListed, sourceListed } from './policy'

// Package rows omit devDependencies. Workspace roots append that group last, so an invalid
// dev map is diagnosed after the others.
const rowGroups = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const
const workspaceGroups = [...rowGroups, 'devDependencies']
const lockKeys = [
  'lockfileVersion',
  'configVersion',
  'workspaces',
  'trustedDependencies',
  'patchedDependencies',
  'packageExtensions',
  'overrides',
  'packages',
  'catalog',
  'catalogs',
]
const rowKey = /^(?:(?:@[\w.-]+\/)?[\w.-]+\/)*(?:@[\w.-]+\/)?[\w.-]+$/
const repair = 'regenerate bun.lock'
const gitSpec = /^(?:github:|git\+(?:https?|ssh|file|git):)/
const fileSpec = /^(?:file:|link:)/
const tarballSpec = /^(?:https?:\/\/|(?:(?:[a-zA-Z]:)?[\\/])?[^:]*\.(?:tgz|tar(?:\.gz)?)$)/i

type Row = { key: string; name: string; spec: string; info?: Dict }
type Rows = ReadonlyMap<string, Row>

// Bun 1.4.5 src/install/lockfile/bun.lock.rs:750–893 (writer),
// 2431–2476, 2542–2574 and 2636–2735 (fixed URL, info, tag and integrity positions).
function nonRegistryIntegrity(tuple: unknown[], spec: string, invalid: string): string {
  if (spec === 'root:' || fileSpec.test(spec)) {
    if (tuple.length !== 2) throw new Error(invalid)
    return ''
  }
  const hasTag = gitSpec.test(spec)
  if (hasTag ? typeof tuple[2] !== 'string' : !tarballSpec.test(spec)) throw new Error(invalid)
  const hashIndex = hasTag ? 3 : 2
  if (tuple.length === hashIndex) return ''
  const hash = tuple[hashIndex]
  if (tuple.length !== hashIndex + 1 || typeof hash !== 'string') {
    throw new Error(invalid)
  }
  return hash
}

function stringField(field: unknown, invalid: string): string {
  if (typeof field !== 'string') throw new Error(invalid)
  return field
}

function rowInfo(tuple: unknown[], id: string, row: Row, policy: Policy, label: string): Dict {
  const invalid = `${label} has an invalid package tuple; ${repair}`
  const isVersion = version.test(row.spec)
  if (isVersion && tuple.length !== 4) throw new Error(invalid)
  const url = isVersion ? stringField(tuple[1], invalid) : ''
  const integrity = isVersion
    ? stringField(tuple[3], invalid)
    : nonRegistryIntegrity(tuple, row.spec, invalid)
  const info = record(tuple[isVersion ? 2 : 1], `${label} package info`, repair)
  // Bun writes an empty URL for the default registry, retaining other tarball URLs.
  const defaultSource = isVersion && (url === '' || scopeSourceListed(policy, row.name, url))
  if (!(defaultSource || sourceListed(policy, id, url, integrity))) {
    throw new Error(
      `${label} source is not listed; ${repair} or list the exact source in ${policy.repairFile}`,
    )
  }
  return info
}

function readRow(key: string, value: unknown, workspaces: Dict, policy: Policy): Row {
  const label = `bun.lock packages[${JSON.stringify(key)}]`
  if (!(rowKey.test(key) && Array.isArray(value) && typeof value[0] === 'string')) {
    throw new Error(`${label} must be a package row starting with name@spec; ${repair}`)
  }
  const id = value[0]
  const parsed = splitId(id)
  if (!parsed) throw new Error(`${label} must start with name@spec; ${repair}`)
  const row: Row = { key, ...parsed }
  if (row.spec.startsWith('workspace:')) {
    const path = row.spec.slice('workspace:'.length)
    if (!(Object.hasOwn(workspaces, path) && value.length === 1)) {
      throw new Error(
        `${label} does not name a valid workspace path ${JSON.stringify(path)}; ${repair}`,
      )
    }
  } else {
    row.info = rowInfo(value, id, row, policy, label)
  }
  return row
}

function lookupPrefixes(key: string): string[] {
  const prefixes: string[] = []
  for (let prefix = key; prefix; prefix = parentPath(prefix)) prefixes.push(prefix)
  prefixes.push('')
  return prefixes
}

function resolveRow(rows: Rows, prefixes: string[], name: string): Row | undefined {
  for (const prefix of prefixes) {
    const row = rows.get(prefix ? `${prefix}/${name}` : name)
    if (row) return row
  }
}

function specs(value: unknown, where: string) {
  if (value === undefined) return []
  return Object.entries(record(value, where, repair)).map(([dep, spec]): [string, string] => {
    if (!(nameShape.test(dep) && typeof spec === 'string' && spec.trim())) {
      throw new Error(
        `${where} ${JSON.stringify(dep)} must have a package name and string spec; ${repair}`,
      )
    }
    return [dep, spec]
  })
}

function checkResolved(
  result: Row,
  dep: string,
  spec: string,
  group: (typeof rowGroups)[number],
  override: string | undefined,
  where: string,
) {
  const selected = override ?? spec
  const hasAlias = selected.startsWith('npm:')
  const alias = hasAlias ? splitId(selected.slice(4)) : undefined
  if (hasAlias && !alias) throw new Error(`${where} has a malformed npm alias; ${repair}`)
  const expected = alias?.name ?? dep
  if (result.name !== expected) {
    throw new Error(`${where} resolves to ${result.name}, expected ${expected}; ${repair}`)
  }
  // Bun may retain a served peer outside its declared range (bun.lock.rs:3067–3086).
  if (group === 'peerDependencies') return
  // A protocol or dist-tag override is name-only (source policy still applies); an alias
  // override, like an alias spec, is checked against its target range.
  const effective = alias?.spec ?? selected
  if (
    isRange(effective) &&
    !(version.test(result.spec) && Bun.semver.satisfies(result.spec, effective))
  ) {
    throw new Error(
      `${where} resolves to ${JSON.stringify(result.spec)} outside ${JSON.stringify(effective)}; ${repair}`,
    )
  }
}

function checkEdges(rows: Rows, key: string, info: Dict, overrides: ReadonlyMap<string, string>) {
  const prefixes = lookupPrefixes(key)
  const label = `bun.lock packages[${JSON.stringify(key)}]`
  names(
    Object.hasOwn(info, 'optionalPeers') ? info.optionalPeers : [],
    `${label} optionalPeers`,
    repair,
  )
  const unresolved = new Set(
    Object.hasOwn(info, 'unresolved') ? names(info.unresolved, `${label} unresolved`, repair) : [],
  )
  // Bun 1.4.5 bun.lock.rs:3028–3032, 3530–3535 clears even a visible
  // resolution for listed optional dependencies, never for required edges.
  const shouldResolve = (group: (typeof rowGroups)[number], name: string, spec: string) =>
    !(spec.startsWith('workspace:') || (group === 'optionalDependencies' && unresolved.has(name)))
  const children: string[] = []
  for (const group of rowGroups) {
    for (const [dep, spec] of specs(info[group], `${label} ${group}`)) {
      if (!shouldResolve(group, dep, spec)) continue
      const where = `${label} ${group}.${dep}`
      const result = resolveRow(rows, prefixes, dep)
      // Bun's may_stay_unresolved (bun.lock.rs:3298–3300) includes any optional or peer edge.
      if (!result && group !== 'dependencies') continue
      if (!result) throw new Error(`${where} has no locked package; ${repair}`)
      checkResolved(result, dep, spec, group, overrides.get(dep), where)
      children.push(result.key)
    }
  }
  return children
}

function addWorkspaceRoots(pending: string[], rows: Rows, path: string, value: unknown) {
  const label = `bun.lock workspaces[${JSON.stringify(path)}]`
  const workspace = record(value, label, repair)
  const name = workspace.name
  if (name !== undefined && !(typeof name === 'string' && nameShape.test(name))) {
    throw new Error(`${label} name must be a package name; ${repair}`)
  }
  const prefixes = typeof name === 'string' ? [name, ''] : ['']
  for (const group of workspaceGroups) {
    for (const [dep, spec] of specs(workspace[group], `${label} ${group}`)) {
      if (spec.startsWith('workspace:')) continue
      const row = resolveRow(rows, prefixes, dep)
      if (row) pending.push(row.key)
    }
  }
}

function workspaceRoots(rows: Rows, workspaces: Dict) {
  const pending: string[] = []
  for (const [path, value] of Object.entries(workspaces))
    addWorkspaceRoots(pending, rows, path, value)
  return pending
}

function checkReachability(pending: string[], edges: ReadonlyMap<string, string[]>) {
  const reached = new Set<string>()
  for (const key of pending) {
    if (reached.has(key)) continue
    reached.add(key)
    const children = edges.get(key)
    if (children) for (const child of children) pending.push(child)
  }
  for (const key of edges.keys()) {
    if (!reached.has(key)) {
      throw new Error(
        `bun.lock packages[${JSON.stringify(key)}] is unreachable from workspaces; ${repair}`,
      )
    }
  }
}

// bun.lock.rs:1928–1932 reads applied records, not rules. The manifest supplies rules;
// install_with_manager.rs:256–269, 826–864 and 1633–1645 reject reconciliation in frozen mode.
// Existing edges are already in `packages`; see package_extensions.rs:330–348 and 681–741.
function checkPackageExtensions(value: unknown) {
  for (const [id, entry] of Object.entries(record(value, 'bun.lock packageExtensions', repair))) {
    const label = `bun.lock packageExtensions[${JSON.stringify(id)}]`
    const parsed = splitId(id)
    if (!(parsed && version.test(parsed.spec))) {
      throw new Error(`${label} must name a registry package version; ${repair}`)
    }
    const fields = Object.entries(record(entry, label, repair))
    if (fields.length === 0) throw new Error(`${label} must contain an edge list; ${repair}`)
    for (const [key, list] of fields) {
      if (!['dependencies', 'peerDependencies', 'optionalPeers'].includes(key)) {
        throw new Error(`${label} has an unknown edge list; ${repair}`)
      }
      const entries = names(list, `${label} ${key}`, repair)
      if (entries.length === 0 || new Set(entries).size !== entries.length) {
        throw new Error(`${label} ${key} must contain distinct package names; ${repair}`)
      }
    }
  }
}

export function checkGraph(lock: Dict, policy: Policy) {
  // v2 tightens Bun's integrity and Git-tag validation without changing these tuples or keys.
  // v3 adds scoped override objects, which this graph check cannot interpret (bun.lock.rs:87–109).
  if (lock.lockfileVersion === 3) {
    throw new Error(
      'bun.lock lockfileVersion 3 scoped overrides are not audited; remove scoped overrides and regenerate bun.lock',
    )
  }
  if (lock.lockfileVersion !== 1 && lock.lockfileVersion !== 2) {
    throw new Error(`bun.lock lockfileVersion must be 1 or 2; ${repair}`)
  }
  for (const key of Object.keys(lock)) {
    if (!lockKeys.includes(key))
      throw new Error(`bun.lock unknown top-level key ${JSON.stringify(key)}; ${repair}`)
  }
  if (Object.hasOwn(lock, 'packageExtensions')) checkPackageExtensions(lock.packageExtensions)
  const workspaces = record(lock.workspaces, 'bun.lock workspaces', repair)
  const rows = new Map<string, Row>()
  for (const [key, value] of Object.entries(record(lock.packages, 'bun.lock packages', repair))) {
    rows.set(key, readRow(key, value, workspaces, policy))
  }
  const overrides = new Map(specs(lock.overrides, 'bun.lock overrides'))
  const edges = new Map<string, string[]>()
  for (const [key, row] of rows) {
    if (row.info) edges.set(key, checkEdges(rows, key, row.info, overrides))
  }
  checkReachability(workspaceRoots(rows, workspaces), edges)
}
