import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  type ResolvedVisualIdentity,
  resolveVisualIdentity,
  type VisualIdentityInput,
  type VisualIdentityLayer,
} from '../../../packages/ui/src/visual-identity/index.ts'

type SkinPatch = Omit<VisualIdentityLayer, 'assets' | 'contexts'>
export type SkinIdentity = SkinPatch & { contexts?: Record<string, SkinPatch> }

type SkinAssets = { logo?: string; icon?: string; fonts?: Record<string, string> }
type LocalSkinAssets = Omit<SkinAssets, 'fonts'> & { fonts: Record<string, string> }
const bindingKinds = ['components', 'templates'] as const
type BindingKind = (typeof bindingKinds)[number]
type SkinBindings = Record<BindingKind, Record<string, string>>
export type SkinBindingCatalog = Record<
  BindingKind,
  Record<string, { neutral: string; skins: readonly string[] }>
>

export type LocalSkinAdapter = (readJson: (relativePath: string) => unknown) => {
  sourceVersion: string
  identity: SkinIdentity
  assets?: SkinAssets
  bindings?: Partial<SkinBindings>
}

export type LocalSkinInput = Omit<VisualIdentityInput, 'skin'> & {
  manifestPath?: string
  adapter: LocalSkinAdapter
  catalog: SkinBindingCatalog
}

export type LocalSkinResult = {
  identity: ResolvedVisualIdentity
  bindings: SkinBindings
  assets: LocalSkinAssets
  gaps: string[]
}

function readJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new Error(`Skin: cannot read ${label} as JSON`, { cause })
  }
}

export function readManifest(path: string) {
  const value = readJson(path, 'manifest')
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Skin: manifest must be an object')
  }
  const { schemaVersion, sourceVersion, directory, ...extra } = value as Record<string, unknown>
  if (schemaVersion !== 1) {
    throw new Error(`Skin: manifest.schemaVersion must be 1 (got ${JSON.stringify(schemaVersion)})`)
  }
  if (Object.keys(extra).length !== 0) {
    throw new Error(`Skin: unknown manifest field ${Object.keys(extra)[0]}`)
  }
  if (typeof sourceVersion !== 'string' || !/^[\w][\w.+-]*$/.test(sourceVersion)) {
    throw new Error('Skin: manifest.sourceVersion must be an exact local release identifier')
  }
  return { sourceVersion, directory }
}

function localEntry(
  root: string,
  relative: unknown,
  label: string,
  kind: 'directory' | 'file',
): string | undefined {
  const parts = typeof relative === 'string' ? relative.replace(/^\.\//, '').split('/') : []
  if (parts.length === 0 || !parts.every((part) => /^[\w@-][\w@.-]*$/.test(part))) {
    throw new Error(`Skin: ${label} must be a relative path inside the local copy`)
  }
  let path = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const entry = lstatSync(path, { throwIfNoEntry: false })
    if (!entry) return undefined
    const expected = index === parts.length - 1 ? kind : 'directory'
    if (expected === 'directory' ? !entry.isDirectory() : !entry.isFile()) {
      throw new Error(
        `Skin: ${label} (${relative}) must be a local ${expected}, not a link or special file`,
      )
    }
  }
  return path
}

function resolveAssets(root: string, source: SkinAssets | undefined, gaps: string[]) {
  const files: LocalSkinAssets = { fonts: {} }
  const references: Omit<SkinAssets, 'fonts'> = {}
  for (const role of ['logo', 'icon'] as const) {
    const reference = source?.[role]
    const file =
      reference === undefined ? undefined : localEntry(root, reference, `assets.${role}`, 'file')
    if (file) {
      files[role] = file
      references[role] = reference
    } else {
      gaps.push(`assets.${role}`)
    }
  }
  const fonts: [string, string][] = []
  for (const [family, reference] of Object.entries(source?.fonts ?? {})) {
    const file = localEntry(root, reference, `assets.fonts.${family}`, 'file')
    if (file) fonts.push([family, file])
    else gaps.push(`assets.fonts.${family}`)
  }
  files.fonts = Object.fromEntries(fonts)
  return { files, references }
}

function resolveBindings(
  catalog: SkinBindingCatalog,
  supplied: Partial<SkinBindings> | undefined,
  gaps: string[],
  installed: boolean,
) {
  const bindings: SkinBindings = { components: {}, templates: {} }
  for (const kind of bindingKinds) {
    const selected = supplied?.[kind]
    for (const slot of Object.keys(selected ?? {})) {
      if (!Object.hasOwn(catalog[kind], slot)) throw new Error(`Skin: unknown ${kind}.${slot} slot`)
    }
    bindings[kind] = Object.fromEntries(
      Object.entries(catalog[kind]).map(([slot, binding]) => {
        if (selected && Object.hasOwn(selected, slot)) {
          const choice = selected[slot]!
          if (!binding.skins.includes(choice)) {
            throw new Error(`Skin: unsupported binding ${kind}.${slot}: ${choice}`)
          }
          return [slot, choice]
        }
        if (installed) gaps.push(`${kind}.${slot}`)
        return [slot, binding.neutral]
      }),
    )
  }
  return bindings
}

/** Resolve a directory selected by the caller, without a temporary manifest or a write. */
export function resolveSkinRelease(
  root: string,
  { adapter, catalog, ...identityInput }: Omit<LocalSkinInput, 'manifestPath'>,
  pinnedVersion?: string,
) {
  const gaps: string[] = []
  const source = adapter((relativePath) => {
    const file = localEntry(root, relativePath, 'source', 'file')
    if (!file) throw new Error(`Skin: missing source ${relativePath}`)
    return readJson(file, `source ${relativePath}`)
  })
  if (typeof source.sourceVersion !== 'string' || !/^[\w][\w.+-]*$/.test(source.sourceVersion)) {
    throw new Error('Skin: sourceVersion must be an exact local release identifier')
  }
  if (pinnedVersion !== undefined && source.sourceVersion !== pinnedVersion) {
    throw new Error(
      `Skin: pinned source version ${pinnedVersion} does not match local copy ${source.sourceVersion}`,
    )
  }
  const { files, references } = resolveAssets(root, source.assets, gaps)
  const skin: VisualIdentityLayer = { ...source.identity, assets: references }
  // Validate the default and every declared context before selecting the caller's context.
  resolveVisualIdentity({ skin })
  for (const context of Object.keys(skin.contexts ?? {})) resolveVisualIdentity({ skin, context })
  const result: LocalSkinResult = {
    identity: resolveVisualIdentity({ ...identityInput, skin }),
    bindings: resolveBindings(catalog, source.bindings, gaps, true),
    assets: files,
    gaps,
  }
  return { sourceVersion: source.sourceVersion, result }
}

/** Read-only preflight. The caller publishes only after this returns successfully. */
export function resolveLocalSkin({
  manifestPath,
  adapter,
  catalog,
  ...identityInput
}: LocalSkinInput): LocalSkinResult {
  const gaps: string[] = []
  if (manifestPath === undefined) {
    return {
      identity: resolveVisualIdentity(identityInput),
      bindings: resolveBindings(catalog, undefined, gaps, false),
      assets: { fonts: {} },
      gaps,
    }
  }

  const path = resolve(manifestPath)
  const manifest = readManifest(path)
  const root = localEntry(dirname(path), manifest.directory, 'manifest.directory', 'directory')
  if (!root) throw new Error(`Skin: missing materialized directory ${manifest.directory}`)
  return resolveSkinRelease(root, { adapter, catalog, ...identityInput }, manifest.sourceVersion)
    .result
}
