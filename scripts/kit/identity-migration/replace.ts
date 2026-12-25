import { dlopen, FFIType, ptr } from 'bun:ffi'
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { publishSkinBundle } from '../skin/skin-publish.ts'
import { sha256 } from '../skin/skin-tree.ts'
import { currentFile } from './record.ts'

/**
 * Called at the last instant before a file or directory is moved, after every check of it.
 * Tests save a concurrent edit here.
 */
export type BeforeStep = (path: string, step: 'replace' | 'put back') => void

/** An earlier version had to stay in the scratch directory, so nothing may be retired. */
export class RetainedEdit extends Error {
  override name = 'RetainedEdit'
}

const scratchPrefix = '.identity-migration-'
const { i32, u32, i64, u64 } = FFIType

interface LinuxCalls {
  renameat2(from: number, a: Uint8Array, to: number, b: Uint8Array, flags: number): number
  fcntl(handle: number, command: number, argument: number): number
  getxattr(path: Uint8Array, name: Uint8Array): number
}

function linuxCalls(): LinuxCalls {
  if (process.platform !== 'linux')
    throw new Error(
      'Identity migration: writing needs Linux, which can tell whether a replaced file is still being saved; preview works everywhere',
    )
  const { symbols } = dlopen('libc.so.6', {
    renameat2: { args: [i32, FFIType.ptr, i32, FFIType.ptr, u32], returns: i32 },
    fcntl: { args: [i32, i32, i64], returns: i32 },
    getxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, u64], returns: i32 },
  })
  return {
    renameat2: (from, a, to, b, flags) => symbols.renameat2(from, ptr(a), to, ptr(b), flags),
    fcntl: (handle, command, argument) => symbols.fcntl(handle, command, argument),
    getxattr: (path, name) => symbols.getxattr(ptr(path), ptr(name), null, 0),
  }
}
let calls: LinuxCalls | undefined

/** Refuse before the first write on a platform that cannot replace a file without loss. */
export function requireLosslessReplace(): LinuxCalls {
  calls ??= linuxCalls()
  return calls
}

function hasAccessList(path: string, kind: 'access' | 'default'): boolean {
  const { getxattr } = requireLosslessReplace()
  return getxattr(Buffer.from(`${path}\0`), Buffer.from(`system.posix_acl_${kind}\0`)) >= 0
}

/**
 * A replacement is a new file, which carries permission bits but not an access control list.
 * Refuses early, with the reason; `isFinal` protects a list that is added later.
 */
export function refuseAccessLists(dir: string, paths: readonly string[]) {
  // A new file in the App would inherit its default list.
  const listed = hasAccessList(dir, 'default')
    ? '.'
    : paths.find((path) => hasAccessList(join(dir, path), 'access'))
  if (listed)
    throw new Error(
      `Identity migration: ${listed} has an access control list, which a replacement would lose; nothing was changed`,
    )
}

/** Open a directory without following a link at any level, so a write cannot leave the App. */
function openDirectory(path: string): number {
  // Needs only the right to traverse, as the path itself does.
  const O_PATH = 0o10000000
  const flags = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW
  let handle = openSync('/', flags)
  for (const part of resolve(path).split('/').filter(Boolean)) {
    const parent = handle
    try {
      handle = openSync(`/proc/self/fd/${parent}/${part}`, flags)
    } finally {
      closeSync(parent)
    }
  }
  return handle
}

/** Swap two files in one step. Neither is ever absent, and neither is destroyed. */
function exchange(a: string, b: string): boolean {
  const handles: number[] = []
  try {
    for (const path of [a, b]) handles.push(openDirectory(dirname(path)))
    const [from, to] = [Buffer.from(`${basename(a)}\0`), Buffer.from(`${basename(b)}\0`)]
    const RENAME_EXCHANGE = 2
    return (
      requireLosslessReplace().renameat2(handles[0]!, from, handles[1]!, to, RENAME_EXCHANGE) === 0
    )
  } catch {
    return false
  } finally {
    for (const handle of handles) closeSync(handle)
  }
}

/**
 * Whether a file moved out of the App has its final, expected content and access. The kernel grants
 * a read lease only if nobody has the file open for writing. Its former path no longer leads to it,
 * so no new writer can appear, and the content read next cannot change. A file that cannot be
 * checked counts as unexpected.
 */
function isFinal(path: string, hash: string, mode?: number): boolean {
  let handle: number | undefined
  try {
    if (!lstatSync(path).isFile()) return false
    handle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const { fcntl } = requireLosslessReplace()
    const [F_SETLEASE, F_RDLCK, F_UNLCK] = [1024, 0, 2]
    if (fcntl(handle, F_SETLEASE, F_RDLCK) !== 0) return false
    fcntl(handle, F_SETLEASE, F_UNLCK)
    if (mode !== undefined && (fstatSync(handle).mode & 0o7777) !== mode) return false
    if (hasAccessList(`/proc/self/fd/${handle}`, 'access')) return false
    return sha256(readFileSync(handle)) === hash
  } catch {
    return false
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

/**
 * Replace one file without ever destroying a version that this run did not expect. The new file
 * is swapped in first and the version that came out is checked afterwards, so a save cannot fall
 * between the check and the replacement. An unexpected version, or one still being written, goes
 * back to its path as the same file, so that a write in progress also lands there.
 */
export function replaceFile(
  dir: string,
  scratch: string,
  file: { path: string; mode: number; from: string; content: Uint8Array },
  beforeStep?: BeforeStep,
) {
  const { path, mode, from } = file
  const target = join(dir, path)
  const staged = join(scratch, path.replaceAll('/', '__'))
  const changed = `Identity migration: ${path} changed; preview again`
  // Avoids a needless swap and refuses links on the way; the swap below is what protects data.
  if (currentFile(dir, path)?.hash !== from) throw new Error(changed)
  writeFileSync(staged, file.content, { flag: 'wx', mode: 0o600 })
  chmodSync(staged, mode)
  beforeStep?.(path, 'replace')
  if (!exchange(staged, target)) {
    rmSync(staged)
    throw new Error(`Identity migration: ${path} could not be replaced`)
  }
  if (isFinal(staged, from, mode)) {
    rmSync(staged)
    return
  }
  beforeStep?.(path, 'put back')
  if (exchange(staged, target)) {
    if (isFinal(staged, sha256(file.content), mode)) {
      rmSync(staged)
      throw new Error(changed)
    }
    // Something newer was saved over the migrated file meanwhile: it is the one to keep there.
    exchange(staged, target)
  }
  throw new RetainedEdit(`Identity migration: ${path} changed twice; earlier version: ${staged}`)
}

/**
 * Remove the generated directory only if everything in it is still what the migration wrote, and
 * nothing took it back into use.
 */
export function retireDirectory(
  dir: string,
  scratch: string,
  directory: { path: string; expected: Readonly<Record<string, string>>; unused: () => boolean },
  beforeStep?: BeforeStep,
) {
  const { path, expected, unused } = directory
  // The name that publication expects, so an unexpected directory can go back exclusively.
  const retired = join(scratch, 'bundle')
  beforeStep?.(path, 'replace')
  const parent = openDirectory(dirname(join(dir, path)))
  try {
    renameSync(`/proc/self/fd/${parent}/${basename(path)}`, retired)
  } finally {
    closeSync(parent)
  }
  const names = Object.keys(expected)
  let removable = false
  try {
    removable =
      readdirSync(retired).length === names.length &&
      names.every((name) => isFinal(join(retired, name), expected[name]!)) &&
      unused()
  } catch {
    // What cannot be checked may be in use: the directory goes back.
  }
  if (removable) {
    for (const name of names) rmSync(join(retired, name))
    rmdirSync(retired)
    return
  }
  beforeStep?.(path, 'put back')
  try {
    publishSkinBundle(scratch, join(dir, dirname(path)), basename(path), () => {})
  } catch (cause) {
    throw new RetainedEdit(`Identity migration: ${path} changed; its files: ${retired}`, { cause })
  }
  throw new Error(
    `Identity migration: ${path} or a restored file changed; preview the restoration again`,
  )
}

/** Try both kernel operations on this filesystem, with files of our own, before the first write. */
function requireSupport(scratch: string) {
  const [a, b] = [join(scratch, 'probe-a'), join(scratch, 'probe-b')]
  try {
    writeFileSync(a, 'a')
    writeFileSync(b, 'b')
    if (!(exchange(a, b) && isFinal(a, sha256('b'))))
      throw new Error(
        'Identity migration: this filesystem cannot replace a file without risking a concurrent save; nothing was changed',
      )
  } finally {
    rmSync(a, { force: true })
    rmSync(b, { force: true })
  }
}

/** Private to one run, on the App's own filesystem. Only an empty directory is ever removed. */
export function withScratch<T>(dir: string, run: (scratch: string) => T): T {
  const scratch = mkdtempSync(join(dir, scratchPrefix))
  try {
    requireSupport(scratch)
    return run(scratch)
  } finally {
    if (readdirSync(scratch).length === 0) rmdirSync(scratch)
  }
}

/** A killed run may leave the only copy of an edit there, so the owner looks before going on. */
export function refuseLeftovers(dir: string, own?: string) {
  const found = readdirSync(dir).filter(
    (name) => name.startsWith(scratchPrefix) && join(dir, name) !== own,
  )
  if (found.length)
    throw new Error(
      `Identity migration: ${found.join(', ')} remains from an interrupted run and may hold an edit; review it and move it out of the App first`,
    )
}
