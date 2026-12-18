import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type LocalSkinInput, type LocalSkinResult, resolveLocalSkin } from './local-skin.ts'
import {
  type BindingChange,
  bindingChanges,
  type IdentityChange,
  identityChanges,
  relocateAssets,
  type SkinPreview,
} from './skin-diff.ts'
import {
  entryPlace,
  historyEntries,
  manifestText,
  readPlace,
  type SkinLayout,
  type SkinState,
  skinConflicts,
  skinLayout,
} from './skin-state.ts'
import { type SkinIncoming, swapSkin, withSkinLock } from './skin-swap.ts'
import {
  compareFiles,
  copyFiles,
  plainDirectories,
  relativePath,
  sha256,
  snapshot,
} from './skin-tree.ts'

/** A local release copy to install or adopt, no Skin, or the latest saved revision. */
export type SkinTarget = { source: string } | 'removed' | 'previous'
export type SkinChangeInput = Omit<LocalSkinInput, 'manifestPath' | 'context'> & {
  manifestPath: string
  target: SkinTarget
  /** Named contexts to preview in addition to the default presentation. */
  contexts?: readonly string[]
  /** Directory for a first install; an installed Skin keeps its directory. */
  directory?: string
}
type SkinChangeKind = 'install' | 'update' | 'remove' | 'restore' | 'unchanged'
export type SkinChangePlan = {
  /** Digest of the current copy, the target and the preview inputs; adoption must repeat it. */
  id: string
  kind: SkinChangeKind
  from?: string
  to?: string
  files: { added: string[]; changed: string[]; removed: string[] }
  identity: IdentityChange[]
  bindings: BindingChange[]
  /** Target gaps: unmapped slots and missing assets that fall back to neutral. */
  unresolved: string[]
  /** Local edits to the synchronized copy; adoption refuses them unless explicitly replaced. */
  conflicts: string[]
  preview: SkinPreview[]
}

type Target = { incoming: SkinIncoming; state: SkinState; after: LocalSkinResult[] }
const noSkin: SkinState = { manifest: null, record: null, recordDigest: null, files: null }

function render(input: SkinChangeInput, manifestPath?: string, relocate?: [string, string]) {
  const { adapter, catalog, document, overrides, contexts = [] } = input
  return [undefined, ...contexts].map((context) => {
    const result = resolveLocalSkin({
      adapter,
      catalog,
      document,
      overrides,
      manifestPath,
      context,
    })
    return relocate ? relocateAssets(result, ...relocate) : result
  })
}

function previousTarget(input: SkinChangeInput, layout: SkinLayout): Target {
  const entry = historyEntries(layout.history).at(-1)
  if (entry === undefined) throw new Error('Skin sync: no saved revision to restore')
  const place = entryPlace(layout, entry)
  const state = readPlace(place)
  const manifest = state.manifest ? place.manifest : undefined
  if (!(state.manifest || state.recordDigest)) {
    throw new Error(`Skin sync: saved revision ${place.root} is empty`)
  }
  if (!state.manifest && state.record?.state === 'installed') {
    throw new Error(`Skin sync: saved revision ${place.root} has no manifest and cannot build`)
  }
  // Preview assets where they are now; adoption moves them with the revision.
  const after = render(input, manifest)
  return { incoming: { kind: 'entry', entry, state }, state, after }
}

/** Validate a release copy exactly as a build would, from a disposable staged manifest. */
function sourceTarget(
  input: SkinChangeInput,
  layout: SkinLayout,
  directory: string,
  release: string,
): Target {
  const source = resolve(release)
  const files = snapshot(source)
  if (!files) throw new Error(`Skin sync: missing source directory ${source}`)
  const tree = mkdtempSync(join(tmpdir(), 'kit-skin-sync-'))
  try {
    const copy = join(tree, directory)
    copyFiles(source, copy, files)
    const { sourceVersion } = input.adapter((path) => {
      const file = relativePath(path, 'source')
      if (!Object.hasOwn(files, file)) throw new Error(`Skin sync: missing source ${file}`)
      return JSON.parse(readFileSync(join(copy, file), 'utf8'))
    })
    const manifest = manifestText(sourceVersion, directory)
    writeFileSync(join(tree, layout.name), manifest)
    const after = render(input, join(tree, layout.name), [copy, source])
    const state = { ...noSkin, manifest: sha256(manifest), sourceVersion, directory, files }
    return { incoming: { kind: 'source', source, sourceVersion, directory, files }, state, after }
  } finally {
    rmSync(tree, { recursive: true, force: true })
  }
}

function changeKind(input: SkinChangeInput, current: SkinState, target: SkinState, clean: boolean) {
  const installed = current.manifest !== null || current.record?.state === 'installed'
  if (input.target === 'previous') return 'restore'
  if (input.target === 'removed') return installed ? 'remove' : 'unchanged'
  if (!installed) return 'install'
  const record = current.record?.state === 'installed' ? current.record : undefined
  const same =
    clean &&
    record !== undefined &&
    record.sourceVersion === target.sourceVersion &&
    record.directory === target.directory &&
    Object.values(compareFiles(record.files, target.files ?? {})).every((p) => p.length === 0)
  return same ? 'unchanged' : 'update'
}

/** Read-only: compare the installed copy with a target and render both through the resolver. */
function inspect(input: SkinChangeInput) {
  const layout = skinLayout(input.manifestPath)
  const { name, live } = layout
  const current = readPlace(live)
  const conflicts = skinConflicts(current, name)
  let before: (LocalSkinResult | undefined)[] = []
  try {
    before = render(input, current.manifest ? live.manifest : undefined)
  } catch (cause) {
    conflicts.push(`${name}: current copy does not resolve (${(cause as Error).message})`)
  }
  // The default directory matters only for a release; the swap checks every real destination.
  const directory =
    current.directory ?? relativePath(input.directory ?? 'materialized', 'directory')
  const target: Target =
    input.target === 'removed'
      ? { incoming: { kind: 'removed' }, state: noSkin, after: render(input) }
      : input.target === 'previous'
        ? previousTarget(input, layout)
        : sourceTarget(input, layout, directory, input.target.source)
  const incomingDirectory = target.state.directory
  if (incomingDirectory) plainDirectories(live.root, incomingDirectory)
  if (
    incomingDirectory &&
    incomingDirectory !== current.directory &&
    lstatSync(join(live.root, incomingDirectory), { throwIfNoEntry: false })
  ) {
    conflicts.push(`${incomingDirectory}: exists and is not managed by skin sync`)
  }
  const clean = conflicts.length === 0 && before.length > 0
  const kind: SkinChangeKind = changeKind(input, current, target.state, clean)
  const { document, overrides, contexts, catalog } = input
  const fingerprint = [
    live.manifest,
    kind,
    current,
    target.state,
    contexts,
    catalog,
    document,
    overrides,
    // Both sides of the resolved preview: an adapter change since the preview is drift.
    [...before, ...target.after].map((side) => side && [side.identity, side.bindings, side.gaps]),
  ]
  const preview = target.after.map((after, index) => ({
    ...(index === 0 ? {} : { context: contexts?.[index - 1] }),
    before: before[index],
    after,
  }))
  const plan: SkinChangePlan = {
    id: sha256(JSON.stringify(fingerprint)),
    kind,
    ...(current.sourceVersion === undefined ? {} : { from: current.sourceVersion }),
    ...(target.state.sourceVersion === undefined ? {} : { to: target.state.sourceVersion }),
    files: compareFiles(current.files ?? {}, target.state.files ?? {}),
    identity: identityChanges(preview),
    bindings: bindingChanges(before[0], target.after[0]!),
    unresolved: target.after[0]!.gaps,
    conflicts,
    preview,
  }
  return { plan, layout, current, incoming: target.incoming }
}

/** Preview a change without writing. Adopt it with `applySkinChange` and the returned `id`. */
export function planSkinChange(input: SkinChangeInput): SkinChangePlan {
  return inspect(input).plan
}

/**
 * Adopt a previewed plan. Refuses drift (a different `id`) and local edits unless replaced
 * explicitly. The replaced copy is saved, never deleted; `previous` restores it. Cancellation
 * or a failure before completion moves every file back.
 */
export function applySkinChange(
  input: SkinChangeInput & { plan: string; replaceLocalEdits?: boolean; signal?: AbortSignal },
): SkinChangePlan {
  // Compare with the preview only while holding the lock, so no other change lands in between.
  return withSkinLock(skinLayout(input.manifestPath), (staging) => {
    const { plan, layout, current, incoming } = inspect(input)
    if (plan.id !== input.plan) {
      throw new Error('Skin sync: the copy or target changed since the preview; preview again')
    }
    if (plan.kind === 'unchanged') return plan
    if (plan.conflicts.length > 0 && !input.replaceLocalEdits) {
      throw new Error(`Skin sync: local edits would be replaced: ${plan.conflicts.join('; ')}`)
    }
    swapSkin(layout, current, incoming, staging, input.signal)
    return plan
  })
}

/**
 * The manifest a build should read: `undefined` after an explicit removal, so the App renders
 * its neutral presentation. A manifest missing without a recorded removal stays an error.
 */
export function installedSkinManifest(manifestPath: string): string | undefined {
  const { live } = skinLayout(manifestPath)
  if (lstatSync(live.manifest, { throwIfNoEntry: false })) return manifestPath
  if (readPlace(live).record?.state === 'removed') return undefined
  throw new Error(`Skin: missing manifest ${manifestPath}`)
}
