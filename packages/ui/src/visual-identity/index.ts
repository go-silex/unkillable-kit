import { type ResolvedVisualIdentity, resolveVisualIdentity } from './resolve'

export { COLOR_MODES, type ColorMode } from '../display-theme'
export type {
  ResolvedVisualIdentity,
  VisualIdentityColorPatch,
  VisualIdentityColorRole,
  VisualIdentityInput,
  VisualIdentityLayer,
  VisualIdentityShadow,
  VisualIdentitySource,
} from './resolve'
export { resolveVisualIdentity }

function colorDeclarations(colors: ResolvedVisualIdentity['modes']['light']['colors']): string[] {
  return Object.entries(colors).map(([role, color]) => `  --${role}: ${color};`)
}

function fontDeclaration(families: readonly string[]): string {
  const property = '  --identity-font-sans:'
  const names = families.map((family) => (family.includes(' ') ? `"${family}"` : family))
  const value = `${property} ${names.join(', ')};`
  if (value.length <= 100) return value

  const lines = [property]
  let line = ''
  for (const [index, name] of names.entries()) {
    const item = `${name}${index === names.length - 1 ? ';' : ','}`
    if (line && line.length + 1 + item.length > 100) {
      lines.push(line)
      line = ''
    }
    line += `${line ? ' ' : '    '}${item}`
  }
  lines.push(line)
  return lines.join('\n')
}

/** Project resolved data to ordinary CSS. The caller controls the root's `.dark` class. */
export function visualIdentityCss(identity = resolveVisualIdentity()): string {
  const { typography, spacing, radii, shadows, density } = identity.tokens
  const { x, y, blur, color } = shadows.raised
  return [
    ':root {',
    ...colorDeclarations(identity.modes.light.colors),
    fontDeclaration(typography.sans),
    `  --identity-spacing-unit: ${spacing.unit}rem;`,
    `  --radius: ${radii.base}rem;`,
    `  --identity-shadow-raised: ${x}rem ${y}rem ${blur}rem ${color};`,
    `  --identity-density: ${density.scale};`,
    '}',
    '',
    '.dark {',
    ...colorDeclarations(identity.modes.dark.colors),
    '}',
    '',
  ].join('\n')
}
