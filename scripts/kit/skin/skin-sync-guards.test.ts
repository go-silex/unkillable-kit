import assert from 'node:assert/strict'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { specimenCatalog } from './build-specimen.ts'
import {
  applySkinChange,
  planSkinChange,
  type SkinChangeInput,
  type SkinTarget,
} from './skin-sync.ts'
import { snapshot } from './skin-tree.ts'
import { syntheticAdapter } from './synthetic-adapter.ts'

const here = dirname(fileURLToPath(import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'kit-skin-guards-'))
const release = join(temp, 'release')
let count = 0
const product = () => {
  const root = join(temp, `product-${++count}`)
  mkdirSync(root)
  return join(root, 'skin.json')
}
const input = (manifestPath: string, target: SkinTarget, extra: Partial<SkinChangeInput> = {}) => ({
  manifestPath,
  target,
  adapter: syntheticAdapter,
  catalog: specimenCatalog,
  contexts: ['workspace'],
  ...extra,
})
const adopt = (manifestPath: string, target: SkinTarget, extra: object = {}) =>
  applySkinChange({
    ...input(manifestPath, target, extra),
    plan: planSkinChange(input(manifestPath, target, extra)).id,
    ...extra,
  })
/** A test signal that runs `act` once, at the first step where `when` holds. */
const hook = (when: () => boolean, act: () => void) => {
  let done = false
  return {
    throwIfAborted() {
      if (done || !when()) return
      done = true
      act()
    },
  } as AbortSignal
}
const version = (manifest: string) => JSON.parse(readFileSync(manifest, 'utf8')).sourceVersion

try {
  cpSync(join(here, 'fixture/materialized'), release, { recursive: true })
  const update = join(temp, 'update')
  cpSync(release, update, { recursive: true })
  const design = JSON.parse(readFileSync(join(update, 'design.json'), 'utf8'))
  writeFileSync(join(update, 'design.json'), JSON.stringify({ ...design, sourceVersion: '1.3.0' }))

  // A file reoccupying a rollback destination is never replaced; the swap stops and keeps copies.
  const reoccupied = product()
  adopt(reoccupied, { source: release })
  const original = readFileSync(reoccupied, 'utf8')
  const takeOver = hook(
    () => !existsSync(reoccupied),
    () => {
      writeFileSync(reoccupied, 'third party\n')
      throw new Error('cancelled')
    },
  )
  assert.throws(
    () => adopt(reoccupied, { source: update }, { signal: takeOver }),
    /rollback incomplete/,
  )
  assert.equal(readFileSync(reoccupied, 'utf8'), 'third party\n')
  const kept = snapshot(join(dirname(reoccupied), 'skin.sync/staging'))!
  assert.ok(Object.keys(kept).includes('outgoing/skin.json'))
  assert.equal(
    readFileSync(join(dirname(reoccupied), 'skin.sync/staging/outgoing/skin.json'), 'utf8'),
    original,
  )

  // History replaced by a link while the release is staged: the swap stops, nothing moves outside.
  const relocated = product()
  adopt(relocated, { source: release })
  adopt(relocated, { source: update })
  const history = join(dirname(relocated), 'skin.sync/history')
  const outside = join(temp, 'relocated-history')
  let outsideBefore: ReturnType<typeof snapshot> = null
  const relocate = hook(
    () => existsSync(join(dirname(relocated), 'skin.sync/staging/incoming')),
    () => {
      renameSync(history, outside)
      symlinkSync(outside, history)
      outsideBefore = snapshot(outside)
    },
  )
  const liveBefore = snapshot(join(dirname(relocated), 'materialized'))
  assert.throws(() => adopt(relocated, 'previous', { signal: relocate }), /moved during/)
  assert.deepEqual(snapshot(outside), outsideBefore)
  assert.deepEqual(snapshot(join(dirname(relocated), 'materialized')), liveBefore)
  assert.equal(version(relocated), '1.3.0')

  // Cancelling after staging restores the live copy, keeps staged files aside and frees the lock.
  const cancelled = product()
  adopt(cancelled, { source: release })
  const stop = hook(
    () => existsSync(join(dirname(cancelled), 'materialized')) === false,
    () => {
      throw new Error('cancelled')
    },
  )
  assert.throws(() => adopt(cancelled, { source: update }, { signal: stop }), /cancelled/)
  assert.equal(version(cancelled), '1.2.0')
  assert.ok(!existsSync(join(dirname(cancelled), 'skin.sync/staging')))
  assert.ok(existsSync(join(dirname(cancelled), 'skin.sync/discarded/1')))
  assert.equal(adopt(cancelled, { source: update }).kind, 'update')

  // A restore keeps the saved directory's permissions.
  const restricted = product()
  adopt(restricted, { source: release })
  chmodSync(join(dirname(restricted), 'materialized'), 0o700)
  adopt(restricted, 'removed')
  adopt(restricted, 'previous')
  assert.equal(lstatSync(join(dirname(restricted), 'materialized')).mode & 0o777, 0o700)

  // An adapter that maps only the installed revision's font file differently is drift.
  const remapped = product()
  const font =
    (file: (version: string) => string): typeof syntheticAdapter =>
    (readJson) => {
      const source = syntheticAdapter(readJson)
      return {
        ...source,
        assets: { ...source.assets, fonts: { Arial: file(source.sourceVersion) } },
      }
    }
  const previewed = font(() => 'logo.svg')
  adopt(remapped, { source: release }, { adapter: previewed })
  const approved = planSkinChange(input(remapped, { source: update }, { adapter: previewed })).id
  const installedOnly = font((sourceVersion) =>
    sourceVersion === '1.2.0' ? 'icon.svg' : 'logo.svg',
  )
  assert.throws(
    () =>
      applySkinChange({
        ...input(remapped, { source: update }, { adapter: installedOnly }),
        plan: approved,
      }),
    /changed since the preview/,
  )
  console.log('Sync guards: no replacement, pinned directories, aside copies, modes and assets')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
