import {
  type ResolvedVisualIdentity,
  resolveVisualIdentity,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity/index.ts'

export type IdentityValue = string | number | readonly string[]
export type Mode = 'light' | 'dark'

const neutral = resolveVisualIdentity()
export const colorRoles: ReadonlySet<string> = new Set(Object.keys(neutral.modes.light.colors))
export const modes: readonly Mode[] = ['light', 'dark']

export const colorPath = (mode: Mode, role: string) => `modes.${mode}.colors.${role}`

/** The typed properties that a CSS custom property supplies in the given modes. */
export function tokenPaths(token: string, applies: readonly Mode[]): string[] {
  if (token === '--radius') return ['tokens.radii.base']
  if (token === '--font-sans') return ['tokens.typography.sans']
  return applies.map((mode) => colorPath(mode, token.slice(2)))
}

export const isIdentityToken = (property: string) =>
  property === '--radius' || property === '--font-sans' || colorRoles.has(property.slice(2))

export function readValue(identity: ResolvedVisualIdentity, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (value, key) => (value as Record<string, unknown> | undefined)?.[key],
      identity,
    )
}

export function setValue(layer: VisualIdentityLayer, path: string, value: IdentityValue) {
  const keys = path.split('.')
  const last = keys.pop()!
  let target = layer as Record<string, unknown>
  for (const key of keys) {
    target[key] ??= {}
    target = target[key] as Record<string, unknown>
  }
  target[last] = value
}

export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function fontStack(value: string): readonly string[] | undefined {
  const names = value.split(',').map((name) => {
    const trimmed = name.trim()
    return /^(["'])(.*)\1$/.exec(trimmed)?.[2] ?? trimmed
  })
  return accepted('tokens.typography.sans', names) ? names : undefined
}

function color(value: string): string | undefined {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1]?.toLowerCase()
  if (!hex) return undefined
  return `#${hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex}`
}

/** Let the resolver own validation, one property at a time so contrast is judged on the whole. */
export function accepted(path: string, value: IdentityValue): boolean {
  if (path.startsWith('modes.')) return typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value)
  const layer: VisualIdentityLayer = {}
  setValue(layer, path, value)
  try {
    resolveVisualIdentity({ overrides: layer })
    return true
  } catch {
    return false
  }
}

/** Convert only when the typed value is exactly the CSS value; never approximate. */
export function convert(path: string, css: string): IdentityValue | undefined {
  const value = css.trim()
  if (path === 'tokens.typography.sans') return fontStack(value)
  if (path === 'tokens.radii.base') {
    if (value === '0') return 0
    const rem = /^(\d*\.?\d+)rem$/.exec(value)?.[1]
    return rem === undefined ? undefined : Number(rem)
  }
  return color(value)
}

/** A copied Kit default is not a Product choice and has no typed form of its own. */
export const isNeutral = (path: string, css: string) =>
  readValue(neutral, path) === css.trim().replace(/\s+/g, ' ')
