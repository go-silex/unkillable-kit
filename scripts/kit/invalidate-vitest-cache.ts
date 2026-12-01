/**
 * Root `postinstall`: have the next Vitest run clear its module cache.
 *
 * Vitest clears `node_modules/.vitest-cache` only when the hash of `bun.lock` differs from the one
 * in its `_metadata.json`. A run between a lock change and the install records the new hash beside
 * modules built against the old tree, and the install leaves `bun.lock` as it was, so those modules
 * would outlive it (go-silex/unkillable-kit#377). Neither this hook nor Vitest sees which tree a
 * cached module was built against, so every install marks the cache: the metadata gets a hash that
 * no lockfile has, and the next Vitest start clears the cache through its own lockfile check. The
 * install removes nothing, so a Vitest run in progress keeps the modules it is reading.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const CACHE = 'node_modules/.vitest-cache'
const METADATA = '_metadata.json'
// Vitest records eight hexadecimal or underscore characters, which this value can never equal.
const INSTALL_MARKER = 'cleared by bun install'

export function coverageCacheClearReason(
  metadata: string | undefined,
  metadataMtime: number,
  lockMtime: number | undefined,
): string | undefined {
  if (metadata === undefined) return
  try {
    if (JSON.parse(metadata)?.lockfileHash === INSTALL_MARKER) return 'marked by bun install'
  } catch {
    // Unreadable JSON cannot carry the marker; the age check still applies.
  }
  if (lockMtime !== undefined && lockMtime > metadataMtime)
    return 'bun.lock is newer than the cache metadata'
}

export function prepareParallelCoverageCache(root: string): void {
  const cache = join(root, CACHE)
  const metadataPath = join(cache, METADATA)
  const metadata = statSync(metadataPath, { throwIfNoEntry: false })
  if (!metadata) return
  let text: string
  try {
    text = readFileSync(metadataPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const lock = statSync(join(root, 'bun.lock'), { throwIfNoEntry: false })
  const reason = coverageCacheClearReason(text, metadata.mtimeMs, lock?.mtimeMs)
  if (!reason) return

  // Detach first, as Vitest does: removal must not touch a newly recreated cache.
  const detached = `${cache}.tmp-${randomUUID()}`
  try {
    renameSync(cache, detached)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  rmSync(detached, { recursive: true, force: true })
  console.log(`coverage: cleared Vitest cache (${reason})`)
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '../..')
  const metadata = join(root, CACHE, METADATA)
  // Outside the cache folder, which a Vitest start may move away and remove at any time.
  const pending = join(root, 'node_modules', `.vitest-cache-metadata.${process.pid}.tmp`)
  writeFileSync(pending, `${JSON.stringify({ lockfileHash: INSTALL_MARKER }, null, 2)}\n`)
  try {
    // Vitest reads unparsable metadata as absent and then keeps the cache: replace it whole.
    renameSync(pending, metadata)
  } catch (error) {
    rmSync(pending, { force: true })
    // No cache, or a Vitest start is clearing it: nothing is left to mark.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
