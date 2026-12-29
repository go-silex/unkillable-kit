import { contrast } from './color'
import { neutralColors, neutralTokens } from './neutral'

export type VisualIdentitySource = 'neutral' | 'skin' | 'document' | 'overrides'
export type VisualIdentityColorRole = keyof typeof neutralColors.light
export type VisualIdentityShadow = { x: number; y: number; blur: number; color: string }
export type VisualIdentityColorPatch = Partial<Record<VisualIdentityColorRole, string>>
type VisualIdentityPatch = {
  displayName?: string
  assets?: { logo?: string; icon?: string }
  tokens?: {
    typography?: { sans?: readonly string[] }
    spacing?: { unit?: number }
    radii?: { base?: number }
    shadows?: { raised?: Partial<VisualIdentityShadow> }
    density?: { scale?: number }
  }
  modes?: {
    light?: { colors?: VisualIdentityColorPatch }
    dark?: { colors?: VisualIdentityColorPatch }
  }
}
export type VisualIdentityLayer = VisualIdentityPatch & {
  contexts?: Record<string, VisualIdentityPatch>
}
export type VisualIdentityInput = {
  skin?: VisualIdentityLayer
  document?: VisualIdentityLayer
  overrides?: VisualIdentityLayer
  context?: string
}
export type ResolvedVisualIdentity = {
  displayName: string
  assets: { logo?: string; icon?: string }
  tokens: {
    typography: { sans: readonly string[] }
    spacing: { unit: number }
    radii: { base: number }
    shadows: { raised: VisualIdentityShadow }
    density: { scale: number }
  }
  modes: {
    light: { colors: Record<VisualIdentityColorRole, string> }
    dark: { colors: Record<VisualIdentityColorRole, string> }
  }
  provenance: Record<string, VisualIdentitySource>
  context?: string
}

type RecordValue = Record<string, unknown>
const roles = Object.keys(neutralColors.light)
const pairs: readonly (readonly [VisualIdentityColorRole, VisualIdentityColorRole])[] = [
  ['background', 'foreground'],
  ['card', 'card-foreground'],
  ['popover', 'popover-foreground'],
  ['primary', 'primary-foreground'],
  ['secondary', 'secondary-foreground'],
  ['muted', 'muted-foreground'],
  ['accent', 'accent-foreground'],
  ['sidebar', 'sidebar-foreground'],
  ['sidebar-primary', 'sidebar-primary-foreground'],
  ['sidebar-accent', 'sidebar-accent-foreground'],
]

function object(
  value: unknown,
  path: string,
  source: string,
  keys?: readonly string[],
): RecordValue {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new Error(`${source}: ${path} must be an object`)
  }
  const result = value as RecordValue
  if (keys)
    for (const key of Object.keys(result)) {
      if (!keys.includes(key)) throw new Error(`${source}: unknown ${path}.${key}`)
    }
  return result
}

function fail(source: string, path: string, expected: string): never {
  throw new Error(`${source}: ${path} must be ${expected}`)
}

function isDisplayName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= 200 &&
    !/\p{Cc}/u.test(value)
  )
}

function isLocalAsset(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const path = value.replace(/^(?:\.\/|\/)/, '')
  return path.split('/').every((part) => /^[\w@.-]+$/.test(part) && part !== '..' && part !== '.')
}

function isFontName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^-?[a-z][a-z0-9-]*(?: +[a-z0-9-]+)*$/i.test(value) &&
    !/^(?:inherit|initial|revert|revert-layer|unset|default)$/i.test(value) &&
    value.length <= 100
  )
}

const nonnegative: Record<string, true> = {
  'tokens.spacing.unit': true,
  'tokens.radii.base': true,
  'tokens.shadows.raised.blur': true,
}

function validateNumber(value: unknown, path: string, source: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(source, path, 'a finite number')
  if (nonnegative[path] && value < 0) fail(source, path, 'a nonnegative number')
  if (path === 'tokens.density.scale' && value <= 0) fail(source, path, 'a positive number')
  return value
}

function validateFontStack(value: unknown, path: string, source: string): readonly string[] {
  const expected = 'a nonempty array of safe font family names'
  if (!Array.isArray(value) || value.length === 0) fail(source, path, expected)
  const names = Array.from(value)
  if (!names.every(isFontName)) fail(source, path, expected)
  return names
}

function validateLeaf(value: unknown, path: string, source: string): unknown {
  if (path === 'displayName') {
    if (!isDisplayName(value))
      fail(source, path, 'a nonempty display name without control characters')
    return value
  }
  if (path.startsWith('assets.')) {
    if (!isLocalAsset(value)) fail(source, path, 'a local asset path without traversal')
    return value
  }
  if (path === 'tokens.typography.sans') return validateFontStack(value, path, source)
  if (path.endsWith('.color') || path.includes('.colors.')) {
    if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value))
      fail(source, path, 'an opaque #rrggbb color')
    return value.toLowerCase()
  }
  return validateNumber(value, path, source)
}

const structure: Record<string, readonly string[]> = {
  '': ['displayName', 'assets', 'tokens', 'modes'],
  assets: ['logo', 'icon'],
  tokens: ['typography', 'spacing', 'radii', 'shadows', 'density'],
  'tokens.typography': ['sans'],
  'tokens.spacing': ['unit'],
  'tokens.radii': ['base'],
  'tokens.shadows': ['raised'],
  'tokens.shadows.raised': ['x', 'y', 'blur', 'color'],
  'tokens.density': ['scale'],
  modes: ['light', 'dark'],
  'modes.light': ['colors'],
  'modes.dark': ['colors'],
  'modes.light.colors': roles,
  'modes.dark.colors': roles,
}

function applyPatch(
  target: RecordValue | undefined,
  patch: unknown,
  source: VisualIdentitySource,
  provenance: Record<string, VisualIdentitySource>,
  path = '',
): void {
  const keys = structure[path]!
  const input = object(patch, path || 'layer', source, keys)
  for (const key of keys) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) continue
    const childPath = path ? `${path}.${key}` : key
    if (structure[childPath]) {
      applyPatch(
        target?.[key] as RecordValue | undefined,
        input[key],
        source,
        provenance,
        childPath,
      )
    } else {
      const value = validateLeaf(input[key], childPath, source)
      if (target) {
        target[key] = value
        provenance[childPath] = source
      }
    }
  }
}

function applyLayers(result: ResolvedVisualIdentity, options: RecordValue, context?: string) {
  const target = result as unknown as RecordValue
  for (const source of ['skin', 'document', 'overrides'] as const) {
    if (options[source] === undefined) continue
    const layer = object(options[source], source, source, [...structure['']!, 'contexts'])
    const { contexts, ...patch } = layer
    applyPatch(target, patch, source, result.provenance)
    if (contexts === undefined) continue
    const entries = object(contexts, 'contexts', source)
    for (const [name, entry] of Object.entries(entries)) {
      if (!/^[\w-]+$/.test(name))
        fail(
          source,
          `contexts.${name}`,
          'a context name with letters, digits, hyphens or underscores',
        )
      applyPatch(name === context ? target : undefined, entry, source, result.provenance)
    }
  }
}

function checkContrast(result: ResolvedVisualIdentity) {
  const { provenance } = result
  for (const mode of ['light', 'dark'] as const) {
    for (const [background, foreground] of pairs) {
      const backgroundSource = provenance[`modes.${mode}.colors.${background}`]!
      const foregroundSource = provenance[`modes.${mode}.colors.${foreground}`]!
      if (
        mode === 'light' &&
        background === 'muted' &&
        backgroundSource === 'neutral' &&
        foregroundSource === 'neutral'
      )
        continue
      const ratio = contrast(
        result.modes[mode].colors[background],
        result.modes[mode].colors[foreground],
      )
      if (ratio < 4.5)
        throw new Error(
          `${mode}: ${background} (${backgroundSource}) and ${foreground} (${foregroundSource}) are below 4.5:1 contrast; choose a lighter and darker color for this pair`,
        )
    }
  }
}

export function resolveVisualIdentity(input: VisualIdentityInput = {}): ResolvedVisualIdentity {
  const options = object(input, 'input', 'input', ['skin', 'document', 'overrides', 'context'])
  const { context } = options
  if (context !== undefined && (typeof context !== 'string' || !/^[\w-]+$/.test(context))) {
    fail('input', 'context', 'a context name with letters, digits, hyphens or underscores')
  }
  const provenance: ResolvedVisualIdentity['provenance'] = {
    displayName: 'neutral',
    'assets.logo': 'neutral',
    'assets.icon': 'neutral',
    'tokens.typography.sans': 'neutral',
    'tokens.spacing.unit': 'neutral',
    'tokens.radii.base': 'neutral',
    'tokens.shadows.raised.x': 'neutral',
    'tokens.shadows.raised.y': 'neutral',
    'tokens.shadows.raised.blur': 'neutral',
    'tokens.shadows.raised.color': 'neutral',
    'tokens.density.scale': 'neutral',
  }
  for (const mode of ['light', 'dark'] as const) {
    for (const role of roles) provenance[`modes.${mode}.colors.${role}`] = 'neutral'
  }
  const result: ResolvedVisualIdentity = {
    displayName: 'Untitled',
    assets: {},
    tokens: {
      typography: { sans: [...neutralTokens.typography.sans] },
      spacing: { ...neutralTokens.spacing },
      radii: { ...neutralTokens.radii },
      shadows: { raised: { ...neutralTokens.shadows.raised } },
      density: { ...neutralTokens.density },
    },
    modes: {
      light: { colors: { ...neutralColors.light } },
      dark: { colors: { ...neutralColors.dark } },
    },
    provenance,
    ...(context === undefined ? {} : { context }),
  }
  applyLayers(result, options, context)
  checkContrast(result)
  return result
}
