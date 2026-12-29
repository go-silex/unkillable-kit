import {
  resolveVisualIdentity,
  type VisualIdentityColorPatch,
  type VisualIdentityColorRole,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity'
import { isTokenMap, type TokenMap } from './parse'
import {
  checkLiteral,
  type Expected,
  fontFamilies,
  indexTokens,
  resolveToken,
  type TokenIndex,
  tokenMap,
  validateReferences,
} from './token-index'

export type DocumentDiagnostic = {
  code: 'unsupported-mapping' | 'export-loss'
  path: string
  message: string
}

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
const remLength = /^(?:\d+(?:\.\d+)?|\.\d+)rem$/
const tokenSections = ['colors', 'typography', 'spacing', 'rounded', 'components']
const standardMetadata = ['version', 'name', 'description', 'omitted']

type ReportUnsupported = (path: string, message: string) => void

function invalid(path: string, message: string): never {
  throw new Error(`DESIGN.md ${path}: ${message}`)
}

function colorRole(name: string): VisualIdentityColorRole | undefined {
  if (Object.hasOwn(semanticRoles, name)) return semanticRoles[name]
  if (colorRoles.has(name)) return name as VisualIdentityColorRole
}

// Exact paths only: colors.<role> is shared, colors.light.<role> and colors.dark.<role> per mode.
function colorSlot(path: string): [scope: 'shared' | 'light' | 'dark', role: string] | undefined {
  const parts = path.split('.').slice(1)
  if (parts.length === 1) return ['shared', parts[0]!]
  const [mode, name] = parts
  if (parts.length === 2 && (mode === 'light' || mode === 'dark')) return [mode, name!]
}

function normalizeColors(
  index: TokenIndex,
  unsupported: ReportUnsupported,
): VisualIdentityLayer['modes'] {
  if (!index.groups.has('colors')) return
  const scopes = {
    shared: {} as VisualIdentityColorPatch,
    light: {} as VisualIdentityColorPatch,
    dark: {} as VisualIdentityColorPatch,
  }
  const claimed = new Map<string, string>()
  for (const [path, raw] of index.values) {
    if (!path.startsWith('colors.')) continue
    const [scope, name] = colorSlot(path) ?? []
    const role = name === undefined ? undefined : colorRole(name)
    if (!(scope && role)) {
      unsupported(
        path,
        'No Kit color role at this exact path; reference it from a role to apply it',
      )
      continue
    }
    const previous = claimed.get(`${scope}.${role}`)
    if (previous) invalid(path, `ambiguous Kit role ${role}; already defined by ${previous}`)
    claimed.set(`${scope}.${role}`, path)
    const color = resolveToken(index, raw, path, 'color')
    if (typeof color !== 'string' || !hex.test(color))
      invalid(path, `Kit color role ${role} accepts only opaque #rrggbb, got ${String(color)}`)
    scopes[scope][role] = color
  }
  return {
    light: { colors: { ...scopes.shared, ...scopes.light } },
    dark: { colors: { ...scopes.shared, ...scopes.dark } },
  }
}

function normalizeTypography(
  index: TokenIndex,
  unsupported: ReportUnsupported,
): readonly string[] | undefined {
  for (const path of index.composites) {
    if (path.startsWith('typography.') && path !== 'typography.sans')
      unsupported(path, 'Only typography.sans maps to the Kit font stack')
  }
  if (!index.composites.has('typography.sans')) return
  const sans = index.values.get('typography.sans') as TokenMap
  for (const property of Object.keys(sans)) {
    if (property !== 'fontFamily')
      unsupported(`typography.sans.${property}`, 'Kit has no slot for this property')
  }
  if (!Object.hasOwn(sans, 'fontFamily')) return
  const path = 'typography.sans.fontFamily'
  return fontFamilies(resolveToken(index, sans.fontFamily, path, 'string'), path)
}

function normalizeScale(
  index: TokenIndex,
  section: 'spacing' | 'rounded',
  unsupported: ReportUnsupported,
): number | undefined {
  const accepted = (section === 'spacing' ? ['base', 'unit'] : ['base']).map(
    (key) => `${section}.${key}`,
  )
  const selected = accepted.filter((path) => index.values.has(path))
  if (selected.length > 1)
    invalid(section, 'ambiguous Kit spacing unit; choose either spacing.base or spacing.unit')
  for (const path of index.values.keys()) {
    if (path.startsWith(`${section}.`) && !accepted.includes(path))
      unsupported(path, `Only ${section}.base maps to the Kit scale`)
  }
  const path = selected[0]
  if (!path) return
  const value = resolveToken(index, index.values.get(path), path, index.expected.get(path)!)
  if (typeof value !== 'string' || !remLength.test(value))
    invalid(path, `use an explicit nonnegative rem length, got ${String(value)}`)
  const rem = Number(value.slice(0, -3))
  if (!Number.isFinite(rem)) invalid(path, 'expected a finite rem length')
  return rem
}

// The whole property key selects the rule: a dotted key such as icon.padding is not padding.
function componentStyle(index: TokenIndex, path: string, property: string, raw: unknown) {
  const kind = Object.hasOwn(componentProperties, property)
    ? componentProperties[property as keyof typeof componentProperties]
    : undefined
  const expected: Expected = kind ?? (property === 'typography' ? 'typography' : 'any')
  checkLiteral(expected, raw, path)
  const value = resolveToken(index, raw, path, expected)
  if (!kind) return
  if (typeof value === 'string' && (kind === 'color' ? hex : dimension).test(value)) return value
  invalid(
    path,
    kind === 'color'
      ? 'component projection accepts opaque #rrggbb colors'
      : 'component projection accepts one nonnegative px, em or rem dimension',
  )
}

function normalizeComponents(
  index: TokenIndex,
  tokens: TokenMap,
  unsupported: ReportUnsupported,
): DocumentComponentStyles {
  const entries = []
  for (const [name, properties] of Object.entries(tokens)) {
    const variant = Object.entries(tokenMap(properties, `components.${name}`))
    if (!variant.length) unsupported(`components.${name}`, 'Empty variant has no projected styles')
    const styles = []
    for (const [property, raw] of variant) {
      const path = `components.${name}.${property}`
      if (isTokenMap(raw)) invalid(path, 'expected a token value, not a group')
      const value = componentStyle(index, path, property, raw)
      if (value !== undefined) styles.push([property, value])
      else
        unsupported(
          path,
          'No projection for this property; declare states with separate variant keys',
        )
    }
    if (styles.length) entries.push([name, Object.fromEntries(styles)])
  }
  return Object.fromEntries(entries)
}

function validateMetadata(tree: TokenMap, unsupported: ReportUnsupported) {
  if (!Object.hasOwn(tree, 'name')) invalid('name', 'required by the pinned specification')
  if (typeof tree.name !== 'string' || !tree.name.trim()) invalid('name', 'expected a string')
  if (Object.hasOwn(tree, 'version') && tree.version !== 'alpha')
    invalid('version', 'expected alpha (the pinned specification)')
  for (const section of Object.keys(tree)) {
    if (tokenSections.includes(section) || standardMetadata.includes(section)) continue
    unsupported(
      section,
      section === 'motion'
        ? 'Kit identity has no motion tokens'
        : 'No mapping for this field; keep Product metadata outside the portable document',
    )
  }
}

/**
 * Validate the whole Document, then project it. Any invalid projected value, reference, role
 * or required field throws before a layer exists, so callers keep their last valid identity.
 */
export function normalizeDesignTokens(tree: TokenMap, diagnostics: DocumentDiagnostic[]) {
  const unsupported: ReportUnsupported = (path, message) => {
    diagnostics.push({ code: 'unsupported-mapping', path, message })
  }
  validateMetadata(tree, unsupported)
  const index = indexTokens(tree)
  validateReferences(index)
  const layer: VisualIdentityLayer = { displayName: tree.name as string }
  const modes = normalizeColors(index, unsupported)
  if (modes) layer.modes = modes
  const tokens: NonNullable<VisualIdentityLayer['tokens']> = {}
  const sans = normalizeTypography(index, unsupported)
  if (sans) tokens.typography = { sans }
  const unit = normalizeScale(index, 'spacing', unsupported)
  if (unit !== undefined) tokens.spacing = { unit }
  const base = normalizeScale(index, 'rounded', unsupported)
  if (base !== undefined) tokens.radii = { base }
  if (Object.keys(tokens).length) layer.tokens = tokens
  const components = Object.hasOwn(tree, 'components')
    ? normalizeComponents(index, tokenMap(tree.components, 'components'), unsupported)
    : {}
  return { layer, components }
}
