import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { historyEntries, type SkinLayout } from './skin-state.ts'
import { plainDirectories } from './skin-tree.ts'

/** Only this error means files may be out of place; staging is kept for recovery. */
export class SkinRollbackError extends AggregateError {}

/** The exclusive staging directory and a check that no locked directory was moved or replaced. */
export type SkinLock = { staging: string; verify(): void }

/** Directory identity; the Product root may be reached through a link, the rest may not. */
function identity(path: string, follow = false) {
  const entry = (follow ? statSync : lstatSync)(path, { throwIfNoEntry: false })
  return entry?.isDirectory() ? `${entry.dev}:${entry.ino}` : 'not a local directory'
}

/** Remove directories that hold no file. Skin sync never deletes a file. */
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

/** Release the lock: empty staging directories go; any staged file is kept in `discarded/N`. */
function release({ sync }: SkinLayout, { staging, verify }: SkinLock) {
  verify()
  removeEmpty(staging)
  if (!lstatSync(staging, { throwIfNoEntry: false })) return
  plainDirectories(sync, 'discarded')
  const discarded = join(sync, 'discarded')
  mkdirSync(discarded, { recursive: true })
  verify()
  renameSync(staging, join(discarded, String((historyEntries(discarded).at(-1) ?? 0) + 1)))
}

/**
 * Run `change` while holding `<manifest>.sync/staging`, an exclusive directory: concurrent and
 * interrupted changes are refused, not merged. The Product root, `.sync`, its history and staging
 * are pinned by identity; `verify` refuses to go on once any of them was moved or replaced.
 */
export function withSkinLock<T>(layout: SkinLayout, change: (lock: SkinLock) => T): T {
  const { live, sync, history } = layout
  const staging = join(sync, 'staging')
  mkdirSync(sync, { recursive: true })
  plainDirectories(sync, 'history')
  mkdirSync(history, { recursive: true })
  try {
    mkdirSync(staging)
  } catch (cause) {
    throw new Error(`Skin sync: another change is in progress or was interrupted (${staging})`, {
      cause,
    })
  }
  const anchors = [live.root, sync, history, staging]
  const pinned = anchors.map((path, index) => identity(path, index === 0))
  if (pinned.includes('not a local directory')) {
    throw new Error(`Skin sync: ${sync} and its history must be local directories`)
  }
  const lock: SkinLock = {
    staging,
    verify() {
      anchors.forEach((path, index) => {
        if (identity(path, index === 0) !== pinned[index]) {
          throw new Error(`Skin sync: ${path} was moved during the change; stopping`)
        }
      })
    },
  }
  let result: T
  try {
    result = change(lock)
  } catch (cause) {
    // After an incomplete rollback, staging keeps files to recover and blocks further changes.
    if (cause instanceof SkinRollbackError) throw cause
    try {
      release(layout, lock)
    } catch (cleanup) {
      const reason = (cause as Error).message
      throw new SkinRollbackError([cause, cleanup], `${reason}; staging kept at ${staging}`)
    }
    throw cause
  }
  release(layout, lock)
  return result
}
