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
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const modules = join(resolve(import.meta.dirname, '../..'), 'node_modules')
const metadata = join(modules, '.vitest-cache/_metadata.json')
// Vitest records eight hexadecimal or underscore characters, which this value can never equal.
const noLockfile = 'cleared by bun install'
// Outside the cache folder, which a Vitest start may move away and remove at any time.
const pending = join(modules, `.vitest-cache-metadata.${process.pid}.tmp`)
writeFileSync(pending, `${JSON.stringify({ lockfileHash: noLockfile }, null, 2)}\n`)
try {
  // Vitest reads unparsable metadata as absent and then keeps the cache: replace it whole.
  renameSync(pending, metadata)
} catch (error) {
  rmSync(pending, { force: true })
  // No cache, or a Vitest start is clearing it: nothing is left to mark.
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
}
