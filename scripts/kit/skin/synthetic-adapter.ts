import type { LocalSkinAdapter, SkinIdentity } from './local-skin.ts'

type JsonObject = Record<string, unknown>

function object(value: unknown, path: string, keys: readonly string[]): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`synthetic skin: ${path} must be an object`)
  }
  const result = value as JsonObject
  for (const key of Object.keys(result)) {
    if (!keys.includes(key)) throw new Error(`synthetic skin: ${path}.${key} is not supported`)
  }
  return result
}

function string(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() !== value || !value) {
    throw new Error(`synthetic skin: ${path} must be a nonempty string`)
  }
  return value
}

export const colorRoles = ['background', 'foreground', 'primary', 'primary-foreground'] as const

function colors(value: unknown, path: string) {
  const input = object(value, path, colorRoles)
  const output = {} as Record<(typeof colorRoles)[number], string>
  for (const role of colorRoles) {
    const color = string(input[role], `${path}.${role}`)
    if (!/^#[0-9a-f]{6}$/i.test(color)) {
      throw new Error(`synthetic skin: ${path}.${role} must be an opaque #rrggbb color`)
    }
    output[role] = color
  }
  return output
}

function slots(value: unknown, path: string): Record<string, string> {
  if (!Array.isArray(value)) throw new Error(`synthetic skin: ${path} must be an array of pairs`)
  const result: Record<string, string> = Object.create(null)
  for (const [index, pair] of value.entries()) {
    const itemPath = `${path}[${index}]`
    if (!Array.isArray(pair) || pair.length !== 2) {
      throw new Error(`synthetic skin: ${itemPath} must be a [slot, binding] pair`)
    }
    const slot = string(pair[0], `${itemPath}[0]`)
    const binding = string(pair[1], `${itemPath}[1]`)
    if (Object.hasOwn(result, slot))
      throw new Error(`synthetic skin: ${itemPath} duplicates ${slot}`)
    result[slot] = binding
  }
  return result
}

/** Translate the deliberately non-kit-shaped, local specimen source into the adapter contract. */
export const syntheticAdapter: LocalSkinAdapter = (readJson) => {
  const source = object(readJson('design.json'), 'design.json', [
    'sourceVersion',
    'name',
    'fontFamilies',
    'entries',
    'assets',
    'slots',
  ])
  const sourceVersion = string(source.sourceVersion, 'design.json.sourceVersion')
  const displayName = string(source.name, 'design.json.name')
  if (!Array.isArray(source.fontFamilies) || source.fontFamilies.length === 0) {
    throw new Error('synthetic skin: design.json.fontFamilies must be a nonempty array')
  }
  // These are named system families, not downloadable font files.
  const fontFamilies = source.fontFamilies.map((family, index) =>
    string(family, `design.json.fontFamilies[${index}]`),
  )
  if (!Array.isArray(source.entries) || source.entries.length === 0) {
    throw new Error('synthetic skin: design.json.entries must be a nonempty array')
  }
  const contexts: NonNullable<SkinIdentity['contexts']> = Object.create(null)
  for (const [index, value] of source.entries.entries()) {
    const path = `design.json.entries[${index}]`
    const entry = object(value, path, ['context', 'modes'])
    const context = string(entry.context, `${path}.context`)
    if (Object.hasOwn(contexts, context))
      throw new Error(`synthetic skin: ${path}.context duplicates ${context}`)
    // Literal on purpose: a Product receives a copy of this file, so it has no runtime import.
    const modes = object(entry.modes, `${path}.modes`, ['light', 'dark'])
    contexts[context] = {
      modes: {
        light: { colors: colors(modes.light, `${path}.modes.light`) },
        dark: { colors: colors(modes.dark, `${path}.modes.dark`) },
      },
    }
  }
  const assets =
    source.assets === undefined ? {} : object(source.assets, 'design.json.assets', ['logo', 'icon'])
  const sourceSlots =
    source.slots === undefined
      ? {}
      : object(source.slots, 'design.json.slots', ['components', 'templates'])
  return {
    sourceVersion,
    identity: { displayName, tokens: { typography: { sans: fontFamilies } }, contexts },
    assets: {
      logo: assets.logo === undefined ? undefined : string(assets.logo, 'design.json.assets.logo'),
      icon: assets.icon === undefined ? undefined : string(assets.icon, 'design.json.assets.icon'),
    },
    bindings: {
      components:
        sourceSlots.components === undefined
          ? undefined
          : slots(sourceSlots.components, 'design.json.slots.components'),
      templates:
        sourceSlots.templates === undefined
          ? undefined
          : slots(sourceSlots.templates, 'design.json.slots.templates'),
    },
  }
}
