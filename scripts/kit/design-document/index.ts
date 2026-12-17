import { stringify } from 'yaml'
import type {
  ResolvedVisualIdentity,
  VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity'
import {
  type DocumentComponentStyles,
  type DocumentDiagnostic,
  neutralIdentity,
  normalizeDesignTokens,
} from './normalize'
import { parseDesignTokens } from './parse'

export type ImportedDesignDocument = {
  layer: VisualIdentityLayer
  components: DocumentComponentStyles
  diagnostics: readonly DocumentDiagnostic[]
  description: string | undefined
}

/** Parse authoring text without touching files or loading prose references. */
export function importDesignDocument(source: string): ImportedDesignDocument {
  const tree = parseDesignTokens(source)
  const diagnostics: DocumentDiagnostic[] = []
  const { layer, components } = normalizeDesignTokens(tree, diagnostics)
  const { description } = tree
  if (description !== undefined && typeof description !== 'string') {
    throw new Error('DESIGN.md description: expected a string')
  }
  return { layer, components, diagnostics, description }
}

const hex = /^#[0-9a-f]{6}$/i

// The portable dimension grammar uses decimal notation even when a JS number prints an exponent.
function rem(value: number): string {
  const [mantissa, exponent] = String(value).split('e') as [string, string | undefined]
  if (!exponent) return `${mantissa}rem`
  const [integer, fraction = ''] = mantissa.split('.') as [string, string | undefined]
  const digits = integer + fraction
  const point = integer.length + Number(exponent)
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}rem`
  if (point >= digits.length) return `${digits}${'0'.repeat(point - digits.length)}rem`
  return `${digits.slice(0, point)}.${digits.slice(point)}rem`
}

/** Generate a separate standard document; do not use it to rewrite authoring text. */
export function exportDesignDocument(
  identity: ResolvedVisualIdentity,
  source?: ImportedDesignDocument,
) {
  const { tokens, modes } = identity
  const diagnostics: DocumentDiagnostic[] = [...(source?.diagnostics ?? [])]
  const loss = (path: string, message: string) =>
    diagnostics.push({ code: 'export-loss', path, message })
  loss(
    'provenance',
    'DESIGN.md does not carry Kit layer provenance; values are exported as a snapshot',
  )
  if (source)
    loss(
      'source',
      'Prose, omissions, YAML comments, reference expressions and original token organization are not reproduced; keep the original document',
    )
  if (identity.context !== undefined)
    loss(
      'context',
      'Only the selected Visual Context values can be exported, not the context or its bindings',
    )
  for (const asset of Object.keys(identity.assets))
    loss(`assets.${asset}`, 'Keep Product assets in a separate optional manifest')
  if (
    Object.keys(tokens.shadows.raised).some((key) => {
      const field = key as keyof typeof tokens.shadows.raised
      return tokens.shadows.raised[field] !== neutralIdentity.tokens.shadows.raised[field]
    })
  )
    loss('tokens.shadows.raised', 'The pinned format has no structured shadow token')
  if (tokens.density.scale !== neutralIdentity.tokens.density.scale)
    loss('tokens.density.scale', 'There is no portable Kit density setting')
  // Kit imports only opaque hex roles, so other inherited CSS colors stay out of the snapshot.
  const explicit = (colors: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(colors).filter(([, color]) => hex.test(color)))
  const light = explicit(modes.light.colors)
  const dark = explicit(modes.dark.colors)
  if (
    Object.keys(light).length < Object.keys(modes.light.colors).length ||
    Object.keys(dark).length < Object.keys(modes.dark.colors).length
  ) {
    loss(
      'colors',
      'Colors that are not opaque #rrggbb are omitted; re-import against the same lower Kit layers to inherit them',
    )
  }
  const output = {
    version: 'alpha',
    name: identity.displayName,
    ...(source?.description !== undefined && { description: source.description }),
    colors: { light, dark },
    typography: {
      sans: {
        fontFamily: tokens.typography.sans
          .map((family) => (family.includes(' ') ? `"${family}"` : family))
          .join(', '),
      },
    },
    spacing: { base: rem(tokens.spacing.unit) },
    rounded: { base: rem(tokens.radii.base) },
    ...(source && Object.keys(source.components).length > 0 && { components: source.components }),
  }
  return { text: `---\n${stringify(output, { lineWidth: 0 })}---\n`, diagnostics }
}
