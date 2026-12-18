import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  type LocalSkinInput,
  type LocalSkinResult,
  resolveLocalSkin,
  resolveSkinRelease,
} from './local-skin.ts'
import {
  type BindingChange,
  bindingChanges,
  type IdentityChange,
  identityChanges,
  type SkinPreview,
} from './skin-diff.ts'
import { publishSkinBundle } from './skin-publish.ts'
import {
  readGeneration,
  revisions,
  type SkinCopy,
  skinLayout,
  stageGeneration,
  stateDigest,
} from './skin-state.ts'
import { compareFiles, readSkinTree, sha256, treeDigest } from './skin-tree.ts'

/** A local release to adopt, no Skin, or the preceding published state. */
export type SkinTarget = { source: string } | 'removed' | 'previous'
export type SkinChangeInput = Omit<LocalSkinInput, 'manifestPath' | 'context'> & {
  manifestPath: string
  target: SkinTarget
  contexts?: readonly string[]
}

type SkinChangeKind = 'install' | 'update' | 'remove' | 'restore' | 'unchanged'
export type SkinChangePlan = {
  id: string
  kind: SkinChangeKind
  from?: string
  to?: string
  files: ReturnType<typeof compareFiles>
  identity: IdentityChange[]
  bindings: BindingChange[]
  unresolved: string[]
  conflicts: string[]
  preview: SkinPreview[]
}

function render(input: SkinChangeInput, manifestPath?: string) {
  const { adapter, catalog, document, overrides, contexts = [] } = input
  return [undefined, ...contexts].map((context) =>
    resolveLocalSkin({ adapter, catalog, document, overrides, context, manifestPath }),
  )
}

function renderCopy(input: SkinChangeInput, source: string, version?: string) {
  const { adapter, catalog, document, overrides, contexts = [] } = input
  const first = resolveSkinRelease(source, { adapter, catalog, document, overrides }, version)
  const after = [
    first.result,
    ...contexts.map(
      (context) =>
        resolveSkinRelease(
          source,
          { adapter, catalog, document, overrides, context },
          first.sourceVersion,
        ).result,
    ),
  ]
  return { sourceVersion: first.sourceVersion, after }
}

function targetFor(
  input: SkinChangeInput,
  previous: ReturnType<typeof revisions>['previous'],
): {
  copy?: SkinCopy
  after: LocalSkinResult[]
} {
  if (typeof input.target === 'object') {
    const source = resolve(input.target.source)
    const tree = readSkinTree(source)
    const { sourceVersion, after } = renderCopy(input, source)
    return { copy: { source, sourceVersion, tree }, after }
  }
  if (input.target === 'removed') return { after: render(input) }
  if (!previous) throw new Error('Skin sync: no saved revision to restore')
  const copy = readGeneration(previous)
  return {
    copy,
    after: copy ? renderCopy(input, copy.source, copy.sourceVersion).after : render(input),
  }
}

function compareCurrent(input: SkinChangeInput, current: ReturnType<typeof readGeneration>) {
  const conflicts: string[] = []
  if (current?.recorded && current.recorded.digest !== stateDigest(current)) {
    const { tree } = current.recorded
    const paths = new Set([...Object.keys(tree.modes), ...Object.keys(current.tree.modes)])
    for (const path of paths) {
      if (
        tree.modes[path] !== current.tree.modes[path] ||
        tree.files[path] !== current.tree.files[path]
      ) {
        conflicts.push(`${path || 'copy'}: edited locally (contents or permissions)`)
      }
    }
    if (!conflicts.length) conflicts.push('Current manifest edited locally')
  }
  try {
    return { before: render(input, current?.manifest), conflicts }
  } catch (cause) {
    conflicts.push(`Current Skin does not resolve: ${(cause as Error).message}`)
    return { before: [] as LocalSkinResult[], conflicts }
  }
}

function changeKind(
  input: SkinChangeInput,
  current: ReturnType<typeof readGeneration>,
  copy: SkinCopy | undefined,
  clean: boolean,
): SkinChangeKind {
  if (input.target === 'previous') return 'restore'
  if (input.target === 'removed') return current ? 'remove' : 'unchanged'
  if (!current) return 'install'
  return clean &&
    copy &&
    current.sourceVersion === copy.sourceVersion &&
    treeDigest(current.tree) === treeDigest(copy.tree)
    ? 'unchanged'
    : 'update'
}

/** Compare the active copy and target, with no writes even for an unpublished release. */
function inspect(input: SkinChangeInput) {
  const layout = skinLayout(input.manifestPath)
  const root = lstatSync(layout.root, { bigint: true })
  if (!root.isDirectory()) throw new Error('Skin sync: Product root must be a local directory')
  const { active, previous } = revisions(layout)
  const current = readGeneration(active)
  const { before, conflicts } = compareCurrent(input, current)
  const { copy, after } = targetFor(input, previous)
  const kind = changeKind(input, current, copy, conflicts.length === 0)
  const { document, overrides, contexts, catalog } = input
  const preview = after.map((result, index) => ({
    ...(index === 0 ? {} : { context: contexts?.[index - 1] }),
    before: before[index],
    after: result,
  }))
  const id = sha256(
    JSON.stringify([
      layout.baseline,
      `${root.dev}:${root.ino}`,
      active,
      kind,
      current,
      copy,
      before,
      after,
      document,
      overrides,
      contexts,
      catalog,
    ]),
  )
  const plan: SkinChangePlan = {
    id,
    kind,
    ...(current ? { from: current.sourceVersion } : {}),
    ...(copy ? { to: copy.sourceVersion } : {}),
    files: compareFiles(current?.tree.files ?? {}, copy?.tree.files ?? {}),
    identity: identityChanges(preview),
    bindings: bindingChanges(before[0], after[0]!),
    unresolved: after[0]!.gaps,
    conflicts,
    preview,
  }
  return { plan, layout, active, copy }
}

export function planSkinChange(input: SkinChangeInput): SkinChangePlan {
  return inspect(input).plan
}

/** Adopt only the approved plan. Until the atomic publication, the active generation is untouched. */
export function applySkinChange(
  input: SkinChangeInput & { plan: string; replaceLocalEdits?: boolean; signal?: AbortSignal },
): SkinChangePlan {
  const approved = () => {
    const result = inspect(input)
    if (result.plan.id !== input.plan) {
      throw new Error('Skin sync: the copy or target changed since the preview; preview again')
    }
    return result
  }
  input.signal?.throwIfAborted()
  const { plan, layout, active, copy } = approved()
  if (plan.kind === 'unchanged') return plan
  if (plan.conflicts.length && !input.replaceLocalEdits) {
    throw new Error(`Skin sync: local edits would be replaced: ${plan.conflicts.join('; ')}`)
  }
  if (!Number.isSafeInteger(active.number + 1))
    throw new Error('Skin sync: generation number exhausted')
  const { scratch, bundle, digest } = stageGeneration(layout, copy)
  publishSkinBundle(scratch, layout.root, `${layout.prefix}${active.number + 1}`, () => {
    input.signal?.throwIfAborted()
    approved()
    if (treeDigest(readSkinTree(bundle)) !== digest) {
      throw new Error('Skin sync: the staged copy changed; preview again')
    }
    input.signal?.throwIfAborted()
  })
  return plan
}

/** Select the published local manifest, or neutral after an explicit removal. */
export function installedSkinManifest(manifestPath: string): string | undefined {
  const { active } = revisions(skinLayout(manifestPath), 1)
  if (active.number > 0) return active.manifest
  if (active.manifest) return active.manifest
  throw new Error(`Skin: missing manifest ${manifestPath}`)
}
