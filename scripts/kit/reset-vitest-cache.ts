/**
 * Root `postinstall`: drop Vitest's module cache when this install changed the installed tree.
 *
 * Vitest clears `node_modules/.vitest-cache` only when the hash of `bun.lock` changes. A run
 * between a lock change and the install records the new hash beside modules built against the old
 * tree, and the install leaves `bun.lock` as it was, so those modules would outlive it
 * (go-silex/unkillable-kit#377). The installed tree follows from the lock and the Bun that installed
 * it: a record of both, beside the cache, tells this install whether it changed the tree. An install
 * that changed nothing keeps the cache, which a Vitest run in progress may be reading.
 */
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const modules = join(root, 'node_modules')
const cache = join(modules, '.vitest-cache')
const record = join(modules, '.vitest-cache-install')

function read(path: string): string | Buffer {
  try {
    return readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

const installed = createHash('sha256')
  .update(`${Bun.version}\0`)
  .update(read(join(root, 'bun.lock')))
  .digest('hex')
if (read(record).toString() !== installed) {
  // Move the cache away before removing it, as Vitest does, so a run that recreates it at the
  // same time keeps a whole folder.
  const detached = `${cache}.tmp-${process.pid}-${Date.now()}`
  try {
    renameSync(cache, detached)
    rmSync(detached, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  writeFileSync(record, installed)
}
