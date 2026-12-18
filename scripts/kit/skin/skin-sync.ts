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
  activeGeneration,
  readGeneration,
  remainingCopy,
  type SkinCopy,
  skinLayout,
  stageGeneration,
} from './skin-state.ts'
import {
  compareFiles,
  gitFileIdentity,
  gitFiles,
  readSkinTree,
  sha256,
  treeDigest,
} from './skin-tree.ts'

/** A local release to adopt or an explicit removal. */
export type SkinTarget = { source: string } | 'removed'
export type SkinChangeInput = Omit<LocalSkinInput, 'manifestPath' | 'context'> & {
  manifestPath: string
  target: SkinTarget
  contexts?: readonly string[]
}

type SkinChangeKind = 'install' | 'update' | 'remove' | 'unchanged'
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

function renderCopy(input: SkinChangeInput, source: string) {
  const { adapter, catalog, document, overrides, contexts = [] } = input
  const first = resolveSkinRelease(source, { adapter, catalog, document, overrides })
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

function targetFor(input: SkinChangeInput): {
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
  throw new Error('Skin sync: expected a local source or explicit removal')
}

function compareCurrent(input: SkinChangeInput, current: ReturnType<typeof readGeneration>) {
  const conflicts: string[] = []
  const files = current ? gitFiles(current.tree) : {}
  if (current?.recorded) {
    const { added, changed, removed } = compareFiles(current.recorded.files, files)
    for (const path of [...added, ...changed, ...removed])
      conflicts.push(`${path}: edited locally (contents or executable bit)`)
    if (current.recorded.manifest !== gitFileIdentity(current.manifestDigest, current.manifestMode))
      conflicts.push('Current manifest edited locally')
  }
  try {
    return { files, before: render(input, current?.manifest), conflicts }
  } catch (cause) {
    conflicts.push(`Current Skin does not resolve: ${(cause as Error).message}`)
    return { files, before: [] as LocalSkinResult[], conflicts }
  }
}

function inspectActive(input: SkinChangeInput, active: ReturnType<typeof activeGeneration>) {
  if (
    active.recorded &&
    active.manifest &&
    !lstatSync(active.manifest, { throwIfNoEntry: false })
  ) {
    const remaining = remainingCopy(active.manifest)
    return {
      current: undefined,
      remaining,
      files: remaining ? gitFiles(remaining) : {},
      before: [],
      conflicts: ['Current Skin is missing its manifest'],
    }
  }
  const current = readGeneration(active)
  return { current, ...compareCurrent(input, current) }
}

function changeKind(
  installed: boolean,
  current: ReturnType<typeof readGeneration>,
  copy: SkinCopy | undefined,
  identical: boolean,
): SkinChangeKind {
  if (!copy) return installed ? 'remove' : 'unchanged'
  if (!installed) return 'install'
  return identical && current?.sourceVersion === copy.sourceVersion ? 'unchanged' : 'update'
}

/** Compare the active copy and target, with no writes even for an unpublished release. */
function inspect(input: SkinChangeInput) {
  const layout = skinLayout(input.manifestPath)
  const root = lstatSync(layout.root, { bigint: true })
  if (!root.isDirectory()) throw new Error('Skin sync: Product root must be a local directory')
  const active = activeGeneration(layout)
  const {
    current,
    remaining,
    files: currentFiles,
    before,
    conflicts,
  } = inspectActive(input, active)
  const { copy, after } = targetFor(input)
  const files = compareFiles(currentFiles, copy ? gitFiles(copy.tree) : {})
  const identical = !(
    conflicts.length ||
    files.added.length ||
    files.changed.length ||
    files.removed.length
  )
  const kind = changeKind(active.manifest !== undefined, current, copy, identical)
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
      remaining,
      conflicts,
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
    files,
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
    if (treeDigest(readSkinTree(bundle)) !== digest) {
      throw new Error('Skin sync: the staged copy changed; preview again')
    }
    input.signal?.throwIfAborted()
    approved()
  })
  return plan
}
