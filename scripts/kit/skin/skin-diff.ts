import type { VisualIdentitySource } from '../../../packages/ui/src/visual-identity/index.ts'
import type { LocalSkinResult } from './local-skin.ts'

/** One rendered presentation before and after a change; `context` is absent for the default. */
export type SkinPreview = { context?: string; before?: LocalSkinResult; after: LocalSkinResult }
export type IdentityChange = {
  context?: string
  path: string
  before?: unknown
  after?: unknown
  /** The layer that wins after the change: a Document or override keeps winning over the Skin. */
  source?: VisualIdentitySource
}
export type BindingChange = { slot: string; before?: string; after: string }

function flatten(value: unknown, prefix: string, into: Record<string, unknown>) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, into)
    }
  } else into[prefix] = value
  return into
}

/** Resolved properties that change in each previewed context, with the winning layer. */
export function identityChanges(preview: readonly SkinPreview[]): IdentityChange[] {
  const changes: IdentityChange[] = []
  for (const { context, before, after } of preview) {
    const leaves = (result?: LocalSkinResult) => {
      if (!result) return {}
      const { provenance: _provenance, context: _context, ...identity } = result.identity
      return flatten(identity, '', {})
    }
    const old = leaves(before)
    const next = leaves(after)
    for (const path of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
      if (JSON.stringify(old[path]) === JSON.stringify(next[path])) continue
      changes.push({
        ...(context === undefined ? {} : { context }),
        path,
        before: old[path],
        after: next[path],
        source: after.identity.provenance[path],
      })
    }
  }
  return changes
}

export function bindingChanges(before: LocalSkinResult | undefined, after: LocalSkinResult) {
  const changes: BindingChange[] = []
  for (const kind of ['components', 'templates'] as const) {
    for (const [slot, binding] of Object.entries(after.bindings[kind])) {
      const old = before?.bindings[kind][slot]
      if (old !== binding) changes.push({ slot: `${kind}.${slot}`, before: old, after: binding })
    }
  }
  return changes
}

/** Point a result's asset inventory at the directory that will hold it after adoption. */
export function relocateAssets(result: LocalSkinResult, from: string, to: string) {
  const move = (path: string) => (path.startsWith(from) ? to + path.slice(from.length) : path)
  const { logo, icon, fonts } = result.assets
  result.assets = {
    ...(logo === undefined ? {} : { logo: move(logo) }),
    ...(icon === undefined ? {} : { icon: move(icon) }),
    fonts: Object.fromEntries(Object.entries(fonts).map(([family, path]) => [family, move(path)])),
  }
  return result
}
