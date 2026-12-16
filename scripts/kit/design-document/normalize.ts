import {
  resolveVisualIdentity,
  type VisualIdentityColorRole,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity'
import { isTokenMap, readTokenReference } from './parse'

export type DocumentDiagnostic = {
  code: 'unsupported-mapping' | 'export-loss'
  path: string
  message: string
}

type TokenMap = Record<string, unknown>
type Colors = Partial<Record<VisualIdentityColorRole, string>>

const componentProperties = {
  backgroundColor: 'color',
  textColor: 'color',
  rounded: 'dimension',
  padding: 'dimension',
  size: 'dimension',
  height: 'dimension',
  width: 'dimension',
} as const

export type DocumentComponentStyles = Readonly<
  Record<string, Readonly<Partial<Record<keyof typeof componentProperties, string>>>>
>

export const neutralIdentity = resolveVisualIdentity()
const colorRoles = new Set(Object.keys(neutralIdentity.modes.light.colors))
const semanticRoles: Readonly<Partial<Record<string, VisualIdentityColorRole>>> = {
  surface: 'background',
  'on-surface': 'foreground',
  'on-primary': 'primary-foreground',
  'on-secondary': 'secondary-foreground',
  error: 'destructive',
}
const hex = /^#[0-9a-f]{6}$/i
const dimension = /^(?:\d+(?:\.\d+)?|\.\d+)(px|em|rem)$/
const groups = ['colors', 'typography', 'spacing', 'rounded']
const standardMetadata = ['version', 'name', 'description', 'omitted']

type ReportUnsupported = (path: string, message: string) => void

function tokenMap(value: unknown, path: string): TokenMap {
  if (!isTokenMap(value)) throw new Error(`DESIGN.md ${path}: expected a mapping`)
  return value
}

// Validate references even on unmapped tokens. Flat/grouped collisions are errors in the
// portable format independently of whether a token is a Kit role.
function validateTokenTree(tree: TokenMap, section: string, value: unknown) {
  const flattened = new Map<string, string>()
  function leaf(node: unknown, path: string[]) {
    if (groups.includes(section)) {
      const flat = path.slice(1).join('-').replaceAll('.', '-')
      const previous = flattened.get(flat)
      if (previous)
        throw new Error(`DESIGN.md ${path.join('.')}: flattened token conflicts with ${previous}`)
      flattened.set(flat, path.join('.'))
    }
    if (typeof node === 'string' && node.startsWith('{')) {
      readTokenReference(tree, path, { composite: section === 'components' })
    }
  }
  function walk(node: unknown, path: string[]) {
    if (path.length > 22)
      throw new Error(`DESIGN.md ${path.join('.')}: token nesting exceeds 20 groups`)
    if (!isTokenMap(node)) return leaf(node, path)
    for (const [key, child] of Object.entries(node)) walk(child, [...path, key])
  }
  walk(tokenMap(value, section), [section])
}

function colorRole(name: string, value: unknown): VisualIdentityColorRole | undefined {
  if (isTokenMap(value)) return
  if (Object.hasOwn(semanticRoles, name)) return semanticRoles[name]
  if (colorRoles.has(name)) return name as VisualIdentityColorRole
}

function colorValue(tree: TokenMap, path: string[]): string | undefined {
  const value = readTokenReference(tree, path)
  if (typeof value === 'string' && hex.test(value)) return value
}

function mapRoles(
  tree: TokenMap,
  tokens: TokenMap,
  mode: 'light' | 'dark' | undefined,
  colors: Colors,
  unsupported: ReportUnsupported,
) {
  const claimed = new Map<string, string>()
  for (const name of Object.keys(tokens)) {
    if (!mode && (name === 'light' || name === 'dark')) continue
    const path = mode ? ['colors', mode, name] : ['colors', name]
    const address = path.join('.')
    const role = colorRole(name, tokens[name])
    if (!role) {
      unsupported(address, 'No scalar Kit color selection; map leaf tokens to an explicit role')
      continue
    }
    const previous = claimed.get(role)
    if (previous)
      throw new Error(
        `DESIGN.md ${address}: ambiguous Kit role ${role}; already defined by ${previous}`,
      )
    claimed.set(role, address)
    const color = colorValue(tree, path)
    if (color !== undefined) colors[role] = color
    else {
      unsupported(address, 'Kit identity accepts only opaque #rrggbb choices')
      // A declared mode selection owns the slot even if it cannot be normalized.
      delete colors[role]
    }
  }
}

function normalizeColors(
  tree: TokenMap,
  unsupported: ReportUnsupported,
): VisualIdentityLayer['modes'] {
  if (!Object.hasOwn(tree, 'colors')) return
  const shared: Colors = {}
  const colors = tokenMap(tree.colors, 'colors')
  mapRoles(tree, colors, undefined, shared, unsupported)
  const light = { ...shared }
  const dark = { ...shared }
  for (const [mode, target] of [
    ['light', light],
    ['dark', dark],
  ] as const) {
    if (!Object.hasOwn(colors, mode)) continue
    const group = colors[mode]
    if (isTokenMap(group)) mapRoles(tree, group, mode, target, unsupported)
    else unsupported(`colors.${mode}`, 'Kit maps this name only as a mode group')
  }
  return { light: { colors: light }, dark: { colors: dark } }
}

function normalizeTypography(
  tree: TokenMap,
  value: TokenMap,
  unsupported: ReportUnsupported,
): readonly string[] | undefined {
  for (const name of Object.keys(value)) {
    if (name !== 'sans')
      unsupported(`typography.${name}`, 'Only typography.sans maps to the Kit font stack')
  }
  if (!Object.hasOwn(value, 'sans')) return
  const sans = tokenMap(value.sans, 'typography.sans')
  for (const property of Object.keys(sans)) {
    if (property !== 'fontFamily')
      unsupported(`typography.sans.${property}`, 'Kit has no slot for this property')
  }
  if (!Object.hasOwn(sans, 'fontFamily')) return
  const fontFamily = readTokenReference(tree, ['typography', 'sans', 'fontFamily'])
  if (typeof fontFamily !== 'string')
    throw new Error('DESIGN.md typography.sans.fontFamily: expected a font family string')
  return fontFamily
    .split(',')
    .map((family) => family.trim().replace(/^(?:"([^"]*)"|'([^']*)')$/, '$1$2'))
}

function normalizeScale(
  tree: TokenMap,
  section: 'spacing' | 'rounded',
  scale: TokenMap,
  unsupported: ReportUnsupported,
): number | undefined {
  const accepted = section === 'spacing' ? ['base', 'unit'] : ['base']
  const selected = accepted.filter((key) => Object.hasOwn(scale, key))
  if (selected.length > 1)
    throw new Error(
      'DESIGN.md spacing: ambiguous Kit spacing unit; choose either spacing.base or spacing.unit',
    )
  for (const key of Object.keys(scale)) {
    if (!accepted.includes(key))
      unsupported(`${section}.${key}`, `Only ${section}.base maps to the Kit scale`)
  }
  const key = selected[0]
  if (!key) return
  const address = `${section}.${key}`
  const value = isTokenMap(scale[key]) ? undefined : readTokenReference(tree, [section, key])
  if (typeof value !== 'string' || !dimension.test(value) || !value.endsWith('rem')) {
    unsupported(address, 'Use explicit nonnegative rem; no root font size is assumed')
    return
  }
  const rem = Number(value.slice(0, -3))
  if (!Number.isFinite(rem))
    throw new Error(`DESIGN.md ${address}: expected a finite rem dimension`)
  return rem
}

function componentStyle(
  tree: TokenMap,
  path: [string, string, string],
  unsupported: ReportUnsupported,
) {
  const property = path[2] as keyof typeof componentProperties
  if (!Object.hasOwn(componentProperties, property)) {
    unsupported(
      path.join('.'),
      'No projection for this property; declare states with separate variant keys',
    )
    return
  }
  const kind = componentProperties[property]
  const value = readTokenReference(tree, path)
  if (typeof value === 'string' && (kind === 'color' ? hex : dimension).test(value)) return value
  unsupported(
    path.join('.'),
    kind === 'color'
      ? 'Component projection accepts opaque #rrggbb colors'
      : 'Component projection accepts one nonnegative px, em or rem dimension',
  )
}

function normalizeComponents(
  tree: TokenMap,
  tokens: TokenMap,
  unsupported: ReportUnsupported,
): DocumentComponentStyles {
  const entries = []
  for (const [name, properties] of Object.entries(tokens)) {
    const keys = Object.keys(tokenMap(properties, `components.${name}`))
    if (!keys.length) unsupported(`components.${name}`, 'Empty variant has no projected styles')
    const styles = []
    for (const property of keys) {
      const value = componentStyle(tree, ['components', name, property], unsupported)
      if (value !== undefined) styles.push([property, value])
    }
    if (styles.length) entries.push([name, Object.fromEntries(styles)])
  }
  return Object.fromEntries(entries)
}

function validateSections(tree: TokenMap, unsupported: ReportUnsupported) {
  for (const [section, value] of Object.entries(tree)) {
    if (groups.includes(section) || section === 'components' || section === 'motion') {
      validateTokenTree(tree, section, value)
    }
    if (groups.includes(section) || section === 'components' || standardMetadata.includes(section))
      continue
    unsupported(
      section,
      section === 'motion'
        ? 'Kit identity has no motion tokens'
        : 'No mapping for this field; keep Product metadata outside the portable document',
    )
  }
}

function normalizeScales(
  tree: TokenMap,
  unsupported: ReportUnsupported,
): VisualIdentityLayer['tokens'] {
  const tokens: NonNullable<VisualIdentityLayer['tokens']> = {}
  if (Object.hasOwn(tree, 'typography')) {
    const sans = normalizeTypography(tree, tokenMap(tree.typography, 'typography'), unsupported)
    if (sans) tokens.typography = { sans }
  }
  if (Object.hasOwn(tree, 'spacing')) {
    const unit = normalizeScale(tree, 'spacing', tokenMap(tree.spacing, 'spacing'), unsupported)
    if (unit !== undefined) tokens.spacing = { unit }
  }
  if (Object.hasOwn(tree, 'rounded')) {
    const base = normalizeScale(tree, 'rounded', tokenMap(tree.rounded, 'rounded'), unsupported)
    if (base !== undefined) tokens.radii = { base }
  }
  if (Object.keys(tokens).length) return tokens
}

export function normalizeDesignTokens(tree: TokenMap, diagnostics: DocumentDiagnostic[]) {
  const unsupported: ReportUnsupported = (path, message) => {
    diagnostics.push({ code: 'unsupported-mapping', path, message })
  }
  validateSections(tree, unsupported)
  if (Object.hasOwn(tree, 'version') && tree.version !== 'alpha') {
    throw new Error('DESIGN.md version: expected alpha (the pinned specification)')
  }
  const layer: VisualIdentityLayer = {}
  if (Object.hasOwn(tree, 'name')) {
    if (typeof tree.name !== 'string') throw new Error('DESIGN.md name: expected a string')
    layer.displayName = tree.name
  }
  const modes = normalizeColors(tree, unsupported)
  if (modes) layer.modes = modes
  const tokens = normalizeScales(tree, unsupported)
  if (tokens) layer.tokens = tokens
  const components = Object.hasOwn(tree, 'components')
    ? normalizeComponents(tree, tokenMap(tree.components, 'components'), unsupported)
    : {}
  return { layer, components }
}
