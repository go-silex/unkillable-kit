import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import {
  entryPlace,
  historyEntries,
  manifestText,
  readPlace,
  type SkinLayout,
  type SkinRecord,
  type SkinState,
} from './skin-state.ts'
import {
  compareFiles,
  copyFiles,
  plainDirectories,
  type SkinFiles,
  sha256,
  snapshot,
} from './skin-tree.ts'

/** What replaces the live copy: a local release copy, a saved history entry, or no Skin. */
export type SkinIncoming =
  | { kind: 'source'; source: string; sourceVersion: string; directory: string; files: SkinFiles }
  | { kind: 'entry'; entry: number; state: SkinState }
  | { kind: 'removed' }

/** Remove directories that hold no file; skin sync never deletes saved files. */
/** Only this error means files may be out of place; staging is kept for recovery. */
class SkinRollbackError extends AggregateError {}

const sameState = (a: SkinState, b: SkinState) =>
  JSON.stringify([a.manifest, a.recordDigest, a.directory, a.files]) ===
  JSON.stringify([b.manifest, b.recordDigest, b.directory, b.files])

function removeEmpty(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry?.isDirectory()) return
  for (const name of readdirSync(path)) removeEmpty(join(path, name))
  try {
    rmdirSync(path)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw cause
  }
}

/**
 * Run `change` while holding `<manifest>.sync/staging`, an exclusive directory: concurrent and
 * interrupted changes are refused, not merged. The directory is removed when `change` ends.
 */
export function withSkinLock<T>(layout: SkinLayout, change: (staging: string) => T): T {
  const staging = join(layout.sync, 'staging')
  mkdirSync(layout.sync, { recursive: true })
  try {
    mkdirSync(staging)
  } catch (cause) {
    throw new Error(`Skin sync: another change is in progress or was interrupted (${staging})`, {
      cause,
    })
  }
  let result: T
  try {
    result = change(staging)
  } catch (cause) {
    // After an incomplete rollback, staging keeps files to recover and blocks further changes.
    if (!(cause instanceof SkinRollbackError)) rmSync(staging, { recursive: true, force: true })
    throw cause
  }
  rmSync(staging, { recursive: true, force: true })
  return result
}

/**
 * Copy the incoming revision into staging and verify the copy against what was previewed. A saved
 * entry is copied, never moved: history only grows, and the swap moves only verified copies.
 */
function stage(layout: SkinLayout, incoming: SkinIncoming, staging: string) {
  if (incoming.kind === 'entry') {
    const { state } = incoming
    const { root } = entryPlace(layout, incoming.entry)
    for (const path of items(layout, state)) {
      if (path === state.directory) copyFiles(join(root, path), join(staging, path), state.files!)
      else copyFileSync(join(root, path), join(staging, path))
    }
    const copied = readPlace({
      root: staging,
      manifest: join(staging, layout.name),
      record: join(staging, 'record.json'),
    })
    if (!sameState(copied, state)) {
      throw new Error('Skin sync: the saved revision changed since the preview; preview again')
    }
    return
  }
  if (incoming.kind === 'removed') {
    writeFileSync(join(staging, 'record.json'), '{ "schemaVersion": 1, "state": "removed" }\n')
    return
  }
  const { directory, files, sourceVersion } = incoming
  copyFiles(incoming.source, join(staging, directory), files)
  const copied = snapshot(join(staging, directory)) ?? {}
  if (Object.values(compareFiles(copied, files)).some((paths) => paths.length > 0)) {
    throw new Error('Skin sync: the source changed while it was copied; preview again')
  }
  const manifest = manifestText(sourceVersion, directory)
  const record: SkinRecord = {
    schemaVersion: 1,
    state: 'installed',
    sourceVersion,
    directory,
    manifest: sha256(manifest),
    files,
  }
  writeFileSync(join(staging, layout.name), manifest)
  writeFileSync(join(staging, 'record.json'), `${JSON.stringify(record, null, 2)}\n`)
}

/** Names of the items staging holds once `stage` succeeds. */
function incomingItems(layout: SkinLayout, incoming: SkinIncoming) {
  if (incoming.kind === 'entry') return items(layout, incoming.state)
  if (incoming.kind === 'removed') return ['record.json']
  return [layout.name, incoming.directory, 'record.json']
}

function items({ name }: SkinLayout, state: SkinState) {
  return [
    ...(state.manifest ? [name] : []),
    ...(state.directory && state.files ? [state.directory] : []),
    ...(state.recordDigest ? ['record.json'] : []),
  ]
}

/**
 * Save the live copy as a new history entry and move the staged revision in its place. This is
 * the layer that enforces adoption: every rename, including rollback, starts and ends below the
 * Product root without crossing a link; the staged copy must match the preview and, after
 * staging, the live copy must still be the approved one. Cancellation or a failure moves completed
 * steps back. Saved entries are never deleted.
 */
export function swapSkin(
  layout: SkinLayout,
  approved: SkinState,
  incoming: SkinIncoming,
  staging: string,
  signal?: AbortSignal,
) {
  const { live, history } = layout
  const saved = join(history, String((historyEntries(history).at(-1) ?? 0) + 1))
  const livePath = (path: string) => (path === 'record.json' ? live.record : join(live.root, path))
  const local = (path: string) => plainDirectories(live.root, relative(live.root, dirname(path)))
  const moves = [
    ...items(layout, approved).map((path) => [livePath(path), join(saved, path)] as const),
    ...incomingItems(layout, incoming).map(
      (path) => [join(staging, path), livePath(path)] as const,
    ),
  ]
  const done: (typeof moves)[number][] = []
  let checked = false
  try {
    for (const move of moves) move.forEach(local)
    checked = true
    signal?.throwIfAborted()
    stage(layout, incoming, staging)
    signal?.throwIfAborted()
    if (!sameState(readPlace(live), approved)) {
      throw new Error('Skin sync: the live copy changed since the preview; preview again')
    }
    for (const move of moves) {
      const [source, destination] = move
      signal?.throwIfAborted()
      move.forEach(local)
      mkdirSync(dirname(destination), { recursive: true })
      if (lstatSync(destination, { throwIfNoEntry: false })) {
        throw new Error(`Skin sync: refusing to replace ${destination}`)
      }
      renameSync(source, destination)
      done.push(move)
    }
  } catch (cause) {
    try {
      for (const [source, destination] of done.reverse()) {
        local(source)
        renameSync(destination, source)
      }
    } catch (rollback) {
      throw new SkinRollbackError(
        [cause, rollback],
        `Skin sync: rollback incomplete; recover files from ${saved} and ${staging}`,
      )
    }
    // Only directories this swap could have created, below checked paths, are pruned.
    if (checked) removeEmpty(saved)
    throw cause
  }
}
