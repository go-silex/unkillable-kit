import {
  closeSync,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { type SkinLock, SkinRollbackError } from './skin-lock.ts'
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
  fileDigest,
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

/** A file the swap creates in the Product: its bytes and, for a saved revision, its mode. */
type Payload = { bytes: Uint8Array | string; mode?: number }
type Staged = { manifest?: Payload; record?: Payload; directory?: string }

const sameState = (a: SkinState, b: SkinState) =>
  JSON.stringify([a.manifest, a.recordDigest, a.directory, a.files]) ===
  JSON.stringify([b.manifest, b.recordDigest, b.directory, b.files])

function sameFiles(path: string, files: SkinFiles) {
  const copied = snapshot(path) ?? {}
  return Object.values(compareFiles(copied, files)).every((paths) => paths.length === 0)
}

/**
 * Copy the incoming directory into `into` and verify it against the preview. The manifest and
 * record stay in memory: the swap creates them in place, exclusively.
 */
function stage(layout: SkinLayout, incoming: SkinIncoming, into: string): Staged {
  if (incoming.kind === 'removed') {
    return { record: { bytes: '{ "schemaVersion": 1, "state": "removed" }\n' } }
  }
  if (incoming.kind === 'source') {
    const { directory, files, sourceVersion } = incoming
    copyFiles(incoming.source, join(into, directory), files)
    if (!sameFiles(join(into, directory), files)) {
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
    return {
      directory,
      manifest: { bytes: manifest },
      record: { bytes: `${JSON.stringify(record, null, 2)}\n` },
    }
  }
  const { state } = incoming
  const place = entryPlace(layout, incoming.entry)
  const changed = () => new Error('Skin sync: the saved revision changed since the preview')
  const saved = (path: string, digest: string | null): Payload | undefined => {
    if (!digest) return undefined
    const mode = lstatSync(path).mode & 0o7777
    const bytes = readFileSync(path)
    if (sha256(bytes) !== digest) throw changed()
    return { bytes, mode }
  }
  const staged: Staged = {
    manifest: saved(place.manifest, state.manifest),
    record: saved(place.record, state.recordDigest),
  }
  if (state.directory && state.files) {
    copyFiles(join(place.root, state.directory), join(into, state.directory), state.files)
    if (!sameFiles(join(into, state.directory), state.files)) throw changed()
    staged.directory = state.directory
  }
  return staged
}

/**
 * Replace the live copy with the incoming revision and save the replaced one as the next history
 * entry, without ever replacing or deleting a file:
 * - a live file leaves by a rename into a directory this swap has just created;
 * - an incoming file is created exclusively, so an existing name stops the swap;
 * - directories move by rename, which refuses a non-empty destination.
 * Every step first checks cancellation, the pinned directories and link-free parents. A failure
 * moves completed steps back the same way; if that is impossible, every copy stays in staging.
 */
export function swapSkin(
  layout: SkinLayout,
  approved: SkinState,
  incoming: SkinIncoming,
  lock: SkinLock,
  signal?: AbortSignal,
) {
  const { live, history } = layout
  const { staging } = lock
  const step = steps(layout, lock, signal)
  try {
    step.guard()
    const into = step.fresh(join(staging, 'incoming'))
    const out = step.fresh(join(staging, 'outgoing'))
    const staged = stage(layout, incoming, into)
    step.guard()
    if (!sameState(readPlace(live), approved)) {
      throw new Error('Skin sync: the live copy changed since the preview; preview again')
    }
    takeOut(layout, approved, out, step.move)
    if (staged.directory) step.move(join(into, staged.directory), join(live.root, staged.directory))
    if (staged.manifest) step.create(live.manifest, staged.manifest)
    if (staged.record) step.create(live.record, staged.record)
    if (approved.manifest || approved.recordDigest || approved.files) {
      step.move(out, join(history, String((historyEntries(history).at(-1) ?? 0) + 1)))
    }
  } catch (cause) {
    try {
      for (const reverse of step.undo.reverse()) reverse()
    } catch (rollback) {
      throw new SkinRollbackError(
        [cause, rollback],
        `Skin sync: rollback incomplete; every copy is kept in ${staging} and ${history}`,
      )
    }
    throw cause
  }
}

/** Move the approved live copy into `out`, checking each item is still the approved one. */
function takeOut(
  { live, name }: SkinLayout,
  approved: SkinState,
  out: string,
  move: (from: string, to: string) => void,
) {
  const leave = (from: string, to: string, matches: () => boolean) => {
    move(from, to)
    if (!matches()) throw new Error(`Skin sync: ${from} changed during the swap; preview again`)
  }
  const { manifest, recordDigest, directory, files } = approved
  if (manifest)
    leave(live.manifest, join(out, name), () => fileDigest(join(out, name)) === manifest)
  if (directory && files) {
    leave(join(live.root, directory), join(out, directory), () =>
      sameFiles(join(out, directory), files),
    )
  }
  if (recordDigest) {
    const to = join(out, 'record.json')
    leave(live.record, to, () => fileDigest(to) === recordDigest)
  }
}

/** The swap's only write primitives, each recording how to undo itself without replacing a file. */
function steps({ live }: SkinLayout, { staging, verify }: SkinLock, signal?: AbortSignal) {
  const local = (path: string) => plainDirectories(live.root, relative(live.root, dirname(path)))
  const undo: (() => void)[] = []
  let asides = 0
  const guard = (...paths: string[]) => {
    signal?.throwIfAborted()
    verify()
    for (const path of paths) local(path)
  }
  const fresh = (path: string) => {
    mkdirSync(dirname(path), { recursive: true })
    mkdirSync(path)
    return path
  }
  const move = (from: string, to: string) => {
    guard(from, to)
    mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
    undo.push(() => {
      guard(from, to)
      mkdirSync(dirname(from), { recursive: true })
      // A file returns by an exclusive link; its staged name stays until the lock is released.
      if (lstatSync(to).isDirectory()) renameSync(to, from)
      else linkSync(to, from)
    })
    verify()
  }
  const create = (path: string, { bytes, mode }: Payload) => {
    guard(path)
    const fd = openSync(path, 'wx')
    const { ino } = fstatSync(fd)
    undo.push(() => {
      guard(path)
      const aside = join(fresh(join(staging, `aside-${++asides}`)), basename(path))
      renameSync(path, aside)
      if (lstatSync(aside).ino !== ino) {
        linkSync(aside, path)
        throw new Error(`Skin sync: ${path} was replaced by another process; kept in staging`)
      }
    })
    try {
      writeFileSync(fd, bytes)
      if (mode !== undefined) fchmodSync(fd, mode)
    } finally {
      closeSync(fd)
    }
    verify()
  }
  return { guard, fresh, move, create, undo }
}
