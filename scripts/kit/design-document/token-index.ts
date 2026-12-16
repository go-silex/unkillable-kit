import { isTokenMap } from './parse'

type TokenMap = Record<string, unknown>

/**
 * Reference targets of the pinned format, keyed by their exact dotted path. Nested and literal
 * dotted keys that spell the same path are one path. Groups organize values but are never values.
 */
export type TokenIndex = {
  values: ReadonlyMap<string, unknown>
  composites: ReadonlySet<string>
  groups: ReadonlySet<string>
}

type MutableIndex = {
  values: Map<string, unknown>
  composites: Set<string>
  groups: Set<string>
  flattened: Map<string, string>
}

const scalarSections = ['colors', 'spacing', 'rounded'] as const
const maxGroups = 20

export function tokenMap(value: unknown, path: string): TokenMap {
  if (!isTokenMap(value)) throw new Error(`DESIGN.md ${path}: expected a mapping`)
  return value
}

function addValue(index: MutableIndex, path: string[], value: unknown) {
  const key = path.join('.')
  if (index.values.has(key)) throw new Error(`DESIGN.md ${key}: duplicate token path`)
  const flat = `${path[0]}.${path.slice(1).join('-').replaceAll('.', '-')}`
  const previous = index.flattened.get(flat)
  if (previous) throw new Error(`DESIGN.md ${key}: flattened token conflicts with ${previous}`)
  index.flattened.set(flat, key)
  index.values.set(key, value)
}

function addGroup(index: MutableIndex, path: string[]) {
  if (path.length > maxGroups + 1)
    throw new Error(`DESIGN.md ${path.join('.')}: token nesting exceeds ${maxGroups} groups`)
  index.groups.add(path.join('.'))
}

function walkScalars(index: MutableIndex, node: TokenMap, path: string[]) {
  addGroup(index, path)
  for (const [key, child] of Object.entries(node)) {
    if (isTokenMap(child)) walkScalars(index, child, [...path, key])
    else addValue(index, [...path, key], child)
  }
}

// A typography entry is either a composite token (only property values) or a group of entries.
function walkTypography(index: MutableIndex, node: unknown, path: string[]) {
  const address = path.join('.')
  if (!isTokenMap(node) || Object.keys(node).length === 0)
    throw new Error(`DESIGN.md ${address}: expected a typography token or group`)
  const children = Object.values(node)
  if (path.length > 1 && !children.some(isTokenMap)) {
    addValue(index, path, node)
    index.composites.add(address)
    return
  }
  if (!children.every(isTokenMap))
    throw new Error(`DESIGN.md ${address}: mixes typography properties and nested entries`)
  addGroup(index, path)
  for (const [key, child] of Object.entries(node)) walkTypography(index, child, [...path, key])
}

export function indexTokens(tree: TokenMap): TokenIndex {
  const index: MutableIndex = {
    values: new Map(),
    composites: new Set(),
    groups: new Set(),
    flattened: new Map(),
  }
  for (const section of scalarSections) {
    if (Object.hasOwn(tree, section))
      walkScalars(index, tokenMap(tree[section], section), [section])
  }
  if (Object.hasOwn(tree, 'typography')) walkTypography(index, tree.typography, ['typography'])
  if (Object.hasOwn(tree, 'motion')) {
    for (const [name, value] of Object.entries(tokenMap(tree.motion, 'motion'))) {
      addValue(index, ['motion', name], tokenMap(value, `motion.${name}`))
      index.composites.add(`motion.${name}`)
    }
  }
  return index
}

function referenceTarget(value: unknown, origin: string) {
  if (typeof value !== 'string' || !value.startsWith('{')) return
  const target = /^\{([^{}\s]+)\}$/.exec(value)?.[1]
  if (!target?.includes('.') || target.split('.').includes('')) {
    throw new Error(`Malformed token reference at ${origin}: ${value}`)
  }
  return target
}

/** Resolve a raw value through exact-path references; groups and missing paths are errors. */
export function resolveToken(
  index: TokenIndex,
  raw: unknown,
  origin: string,
  options: { composite?: boolean } = {},
): unknown {
  let value = raw
  let current = origin
  const seen = new Set([origin])
  for (let target = referenceTarget(value, current); target; ) {
    if (!index.values.has(target)) {
      throw new Error(
        index.groups.has(target)
          ? `Token ${target} is a group, not a value (from ${origin})`
          : `Missing token ${target} (from ${origin})`,
      )
    }
    if (seen.has(target)) throw new Error(`Token reference cycle at ${target} (from ${origin})`)
    seen.add(target)
    current = target
    value = index.values.get(target)
    target = referenceTarget(value, current)
  }
  if (index.composites.has(current) && current !== origin && !options.composite) {
    throw new Error(`Token ${current} is a composite; only components can reference it`)
  }
  return value
}

/** Every reference in the token sections resolves, even when the Kit does not project it. */
export function validateReferences(index: TokenIndex) {
  for (const [path, value] of index.values) {
    if (!index.composites.has(path)) resolveToken(index, value, path)
    else
      for (const [property, raw] of Object.entries(value as TokenMap))
        resolveToken(index, raw, `${path}.${property}`)
  }
}
