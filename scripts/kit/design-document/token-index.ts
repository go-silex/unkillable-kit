import { isCssColor } from './css-color'
import { isTokenMap } from './parse'

type TokenMap = Record<string, unknown>

/** Type of a literal token value in the pinned format's model. */
type TokenKind = 'color' | 'dimension' | 'number' | 'typography' | 'motion'

/** Type a value position expects; a reference there must resolve to a matching token. */
export type Expected =
  | 'color'
  | 'dimension'
  | 'dimension-or-number'
  | 'font-weight'
  | 'string'
  | 'typography'
  | 'scalar'
  | 'any'

/**
 * Reference targets of the pinned format, keyed by their exact dotted path. Nested and literal
 * dotted keys that spell the same path are one path. Groups organize values but are never values.
 * `kinds` holds the type of each literal value; a reference value takes its target's type.
 */
export type TokenIndex = {
  values: ReadonlyMap<string, unknown>
  expected: ReadonlyMap<string, Expected>
  kinds: ReadonlyMap<string, TokenKind>
  composites: ReadonlySet<string>
  groups: ReadonlySet<string>
}

type MutableIndex = {
  values: Map<string, unknown>
  expected: Map<string, Expected>
  kinds: Map<string, TokenKind>
  composites: Set<string>
  groups: Set<string>
  flattened: Map<string, string>
}

const scalarSections = {
  colors: 'color',
  spacing: 'dimension-or-number',
  rounded: 'dimension',
} as const
const typographyProperties: Readonly<Record<string, Expected>> = {
  fontFamily: 'string',
  fontSize: 'dimension',
  fontWeight: 'font-weight',
  lineHeight: 'dimension-or-number',
  letterSpacing: 'dimension',
  fontFeature: 'string',
  fontVariation: 'string',
}
const accepted: Readonly<Record<Expected, readonly TokenKind[] | 'all'>> = {
  color: ['color'],
  dimension: ['dimension'],
  'dimension-or-number': ['dimension', 'number'],
  'font-weight': ['number'],
  string: [],
  typography: ['typography'],
  scalar: ['color', 'dimension', 'number'],
  any: 'all',
}
const labels: Readonly<Record<Expected, string>> = {
  color: 'a CSS color',
  dimension: 'a px, em or rem dimension',
  'dimension-or-number': 'a px, em or rem dimension or a number',
  'font-weight': 'a numeric font weight',
  string: 'a string',
  typography: 'a typography token reference',
  scalar: 'a value',
  any: 'a value',
}
const dimension = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem)$/
const maxGroups = 20

export function tokenMap(value: unknown, path: string): TokenMap {
  if (!isTokenMap(value)) throw new Error(`DESIGN.md ${path}: expected a mapping`)
  return value
}

function invalid(path: string, message: string): never {
  throw new Error(`DESIGN.md ${path}: ${message}`)
}

/** Ordered family names of a fontFamily stack; every entry must name a family. */
export function fontFamilies(value: unknown, path: string): string[] {
  if (typeof value !== 'string' || !value.trim()) invalid(path, 'expected a font family string')
  const families = value
    .split(',')
    .map((family) => family.trim().replace(/^(?:"([^"]*)"|'([^']*)')$/, '$1$2'))
  if (families.some((family) => !family.trim()))
    invalid(path, `empty font family in ${JSON.stringify(value)}`)
  return families
}

const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
// The pinned model reads a quoted unitless number like a YAML number.
const numeric = /^\d*\.?\d+$/
type Literal = TokenKind | 'other' | undefined

// Type of a literal at each position, or undefined when the literal does not fit it.
const literals: Readonly<Record<Expected, (value: unknown) => Literal>> = {
  color: (value) => (typeof value === 'string' && isCssColor(value) ? 'color' : undefined),
  dimension: (value) =>
    typeof value === 'string' && dimension.test(value) ? 'dimension' : undefined,
  'dimension-or-number': (value) =>
    typeof value === 'string' && dimension.test(value)
      ? 'dimension'
      : isNumber(value) || (typeof value === 'string' && numeric.test(value))
        ? 'number'
        : undefined,
  'font-weight': (value) =>
    isNumber(value) || (typeof value === 'string' && value.trim() && isNumber(Number(value)))
      ? 'number'
      : undefined,
  string: (value) => (typeof value === 'string' ? 'other' : undefined),
  typography: () => undefined,
  scalar: () => 'other',
  any: () => 'other',
}

function referenceTarget(value: unknown, origin: string) {
  if (typeof value !== 'string' || !value.startsWith('{')) return
  const target = /^\{([^{}\s]+)\}$/.exec(value)?.[1]
  if (!target?.includes('.') || target.split('.').includes('')) {
    throw new Error(`Malformed token reference at ${origin}: ${value}`)
  }
  return target
}

/** Reject a literal that does not have the type its position requires; references pass. */
export function checkLiteral(expected: Expected, value: unknown, path: string): Literal {
  if (referenceTarget(value, path) !== undefined) return
  const kind = literals[expected](value)
  if (kind === undefined) invalid(path, `expected ${labels[expected]}, got ${String(value)}`)
  return kind
}

function addValue(index: MutableIndex, path: string[], value: unknown, expected: Expected) {
  const key = path.join('.')
  if (index.values.has(key)) throw new Error(`DESIGN.md ${key}: duplicate token path`)
  const flat = `${path[0]}.${path.slice(1).join('-').replaceAll('.', '-')}`
  const previous = index.flattened.get(flat)
  if (previous) throw new Error(`DESIGN.md ${key}: flattened token conflicts with ${previous}`)
  index.flattened.set(flat, key)
  index.values.set(key, value)
  index.expected.set(key, expected)
}

function addGroup(index: MutableIndex, path: string[]) {
  if (path.length > maxGroups + 1)
    throw new Error(`DESIGN.md ${path.join('.')}: token nesting exceeds ${maxGroups} groups`)
  index.groups.add(path.join('.'))
}

function walkScalars(index: MutableIndex, node: TokenMap, path: string[], expected: Expected) {
  addGroup(index, path)
  for (const [key, child] of Object.entries(node)) {
    const childPath = [...path, key]
    if (isTokenMap(child)) {
      walkScalars(index, child, childPath, expected)
      continue
    }
    addValue(index, childPath, child, expected)
    const kind = checkLiteral(expected, child, childPath.join('.'))
    if (kind && kind !== 'other') index.kinds.set(childPath.join('.'), kind)
  }
}

function addTypography(index: MutableIndex, path: string[], node: TokenMap) {
  const address = path.join('.')
  addValue(index, path, node, 'typography')
  index.composites.add(address)
  index.kinds.set(address, 'typography')
  for (const [property, value] of Object.entries(node)) {
    const path = `${address}.${property}`
    const kind = checkLiteral(typographyProperties[property] ?? 'scalar', value, path)
    if (property === 'fontFamily' && kind) fontFamilies(value, path)
  }
}

// Like the pinned classifier, below the section root: an entry holding any recognized property
// is a token, and a token never holds a mapping; otherwise an entry of mappings is a group.
function walkTypography(index: MutableIndex, node: unknown, path: string[]) {
  const address = path.join('.')
  if (path.length === 1) {
    addGroup(index, path)
    for (const [key, child] of Object.entries(tokenMap(node, address)))
      walkTypography(index, child, [...path, key])
    return
  }
  if (!isTokenMap(node) || Object.keys(node).length === 0)
    invalid(address, 'expected a typography token or group')
  const entries = Object.entries(node)
  const recognized = (key: string) => Object.hasOwn(typographyProperties, key)
  const mapped = entries.find(([key, child]) => recognized(key) && isTokenMap(child))
  if (mapped)
    invalid(`${address}.${mapped[0]}`, 'a typography property takes a value, not a mapping')
  if (path.length > 1 && !entries.some(([, child]) => isTokenMap(child)))
    return addTypography(index, path, node)
  if (entries.some(([key]) => recognized(key)) || !entries.every(([, child]) => isTokenMap(child)))
    invalid(address, 'mixes typography properties and nested entries')
  addGroup(index, path)
  for (const [key, child] of entries) walkTypography(index, child, [...path, key])
}

export function indexTokens(tree: TokenMap): TokenIndex {
  const index: MutableIndex = {
    values: new Map(),
    expected: new Map(),
    kinds: new Map(),
    composites: new Set(),
    groups: new Set(),
    flattened: new Map(),
  }
  for (const [section, expected] of Object.entries(scalarSections)) {
    if (Object.hasOwn(tree, section))
      walkScalars(index, tokenMap(tree[section], section), [section], expected)
  }
  if (Object.hasOwn(tree, 'typography')) walkTypography(index, tree.typography, ['typography'])
  if (Object.hasOwn(tree, 'motion')) {
    for (const [name, value] of Object.entries(tokenMap(tree.motion, 'motion'))) {
      addValue(index, ['motion', name], tokenMap(value, `motion.${name}`), 'any')
      index.composites.add(`motion.${name}`)
      index.kinds.set(`motion.${name}`, 'motion')
    }
  }
  return index
}

/**
 * Resolve a raw value through exact-path references. Groups, missing paths, cycles and targets
 * whose type does not fit the origin position are errors naming the origin.
 */
export function resolveToken(
  index: TokenIndex,
  raw: unknown,
  origin: string,
  expected: Expected,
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
  if (current === origin) return value
  const kind = index.kinds.get(current)
  const fits = accepted[expected]
  if (fits !== 'all' && !(kind && fits.includes(kind))) {
    const what = index.composites.has(current) ? `a ${kind} composite` : `a ${kind} value`
    invalid(origin, `${String(raw)} resolves to ${current}, ${what}; expected ${labels[expected]}`)
  }
  return value
}

/** Every reference in the token sections resolves to its expected type, projected or not. */
export function validateReferences(index: TokenIndex) {
  for (const [path, value] of index.values) {
    const expected = index.expected.get(path) ?? 'scalar'
    if (!index.composites.has(path)) resolveToken(index, value, path, expected)
    else
      for (const [property, raw] of Object.entries(value as TokenMap)) {
        const position = expected === 'typography' ? typographyProperties[property] : undefined
        resolveToken(index, raw, `${path}.${property}`, position ?? 'scalar')
      }
  }
}
