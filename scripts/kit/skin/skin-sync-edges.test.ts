import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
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
const temp = mkdtempSync(join(tmpdir(), 'kit-skin-edges-'))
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
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [resolve(here, 'sync-specimen.ts'), ...args], { encoding: 'utf8' })

try {
  cpSync(join(here, 'fixture/materialized'), release, { recursive: true })
  const update = join(temp, 'update')
  cpSync(release, update, { recursive: true })
  const design = JSON.parse(readFileSync(join(update, 'design.json'), 'utf8'))
  writeFileSync(join(update, 'design.json'), JSON.stringify({ ...design, sourceVersion: '1.3.0' }))

  // An edited manifest directory cannot redirect removal to unrelated Product files.
  const redirected = product()
  adopt(redirected, { source: release })
  const assets = join(dirname(redirected), 'product-assets')
  mkdirSync(assets)
  writeFileSync(join(assets, 'keep.txt'), 'product\n')
  const manifest = JSON.parse(readFileSync(redirected, 'utf8'))
  writeFileSync(redirected, JSON.stringify({ ...manifest, directory: 'product-assets' }))
  assert.ok(
    planSkinChange(input(redirected, 'removed')).conflicts.includes('skin.json: edited locally'),
  )
  adopt(redirected, 'removed', { replaceLocalEdits: true })
  assert.equal(readFileSync(join(assets, 'keep.txt'), 'utf8'), 'product\n')
  assert.equal(snapshot(join(dirname(redirected), 'materialized')), null)

  // A linked parent directory is refused before anything is written through it.
  const linked = product()
  const outside = join(temp, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(dirname(linked), 'shared'))
  const throughLink = input(linked, { source: release }, { directory: 'shared/materialized' })
  assert.throws(() => planSkinChange(throughLink), /must be a local directory/)
  assert.deepEqual(snapshot(outside), {})

  // A drifted catalog invalidates the preview.
  const catalogued = product()
  const stale = planSkinChange(input(catalogued, { source: release })).id
  const catalog = structuredClone(specimenCatalog)
  catalog.components.input.neutral = 'plain-input'
  assert.throws(
    () => applySkinChange({ ...input(catalogued, { source: release }, { catalog }), plan: stale }),
    /changed since the preview/,
  )

  // A failed nested swap leaves no history entry that would restore an empty revision.
  const nested = product()
  adopt(nested, { source: release }, { directory: 'nested/materialized' })
  const before = snapshot(dirname(nested))
  // Permissions do not stop root, so the failing rename cannot be provoked there.
  if (process.getuid?.() !== 0) chmodSync(join(dirname(nested), 'nested'), 0o555)
  if (process.getuid?.() !== 0) {
    try {
      assert.throws(() => adopt(nested, { source: update }, {}), /EACCES|permission/i)
    } finally {
      chmodSync(join(dirname(nested), 'nested'), 0o755)
    }
  }
  // Staged copies are set aside in skin.sync/discarded, never deleted; the rest is unchanged.
  const unchanged = Object.entries(snapshot(dirname(nested))!).filter(
    ([path]) => !path.includes('/discarded/'),
  )
  assert.deepEqual(Object.fromEntries(unchanged), before)
  assert.throws(() => planSkinChange(input(nested, 'previous')), /no saved revision/)

  // A saved revision that cannot build is refused instead of previewed as neutral.
  const incomplete = product()
  adopt(incomplete, { source: release })
  rmSync(incomplete)
  adopt(incomplete, 'removed', { replaceLocalEdits: true })
  assert.throws(() => planSkinChange(input(incomplete, 'previous')), /no manifest/)

  // Restore previews the saved revision's own files.
  const restored = product()
  adopt(restored, { source: release })
  adopt(restored, 'removed')
  const logo = planSkinChange(input(restored, 'previous')).preview[0]!.after.assets.logo!
  assert.ok(logo.startsWith(join(dirname(restored), 'skin.sync/history/1/')))
  assert.equal(readFileSync(logo, 'utf8'), readFileSync(join(release, 'logo.svg'), 'utf8'))

  // Restoring into a parent replaced by a link is refused before anything is written.
  const relinked = product()
  adopt(relinked, { source: release }, { directory: 'shared/materialized' })
  adopt(relinked, 'removed')
  rmSync(join(dirname(relinked), 'shared'), { recursive: true })
  const elsewhere = join(temp, 'elsewhere')
  mkdirSync(elsewhere)
  symlinkSync(elsewhere, join(dirname(relinked), 'shared'))
  assert.throws(() => planSkinChange(input(relinked, 'previous')), /must be a local directory/)
  assert.deepEqual(snapshot(elsewhere), {})

  // A live edit landing after the preview, while the release is staged, is refused.
  const raced = product()
  adopt(raced, { source: release })
  const racedDesign = join(dirname(raced), 'materialized/design.json')
  const editDuringStaging = {
    throwIfAborted() {
      if (readFileSync(racedDesign, 'utf8').endsWith(' ')) return
      writeFileSync(racedDesign, `${readFileSync(racedDesign, 'utf8')} `)
    },
  } as AbortSignal
  assert.throws(
    () => adopt(raced, { source: update }, { signal: editDuringStaging }),
    /live copy changed/,
  )
  assert.ok(readFileSync(racedDesign, 'utf8').endsWith(' '))
  assert.equal(JSON.parse(readFileSync(raced, 'utf8')).sourceVersion, '1.2.0')

  // An adapter that maps the same release differently since the preview is drift.
  const remapped = product()
  const previewId = planSkinChange(input(remapped, { source: release })).id
  const adapter: typeof syntheticAdapter = (readJson) => {
    const source = syntheticAdapter(readJson)
    return { ...source, identity: { ...source.identity, displayName: 'Renamed' } }
  }
  assert.throws(
    () =>
      applySkinChange({ ...input(remapped, { source: release }, { adapter }), plan: previewId }),
    /changed since the preview/,
  )

  // A clean cancellation releases the lock, whatever its reason.
  const aggregate = product()
  const cancel = new AbortController()
  cancel.abort(new AggregateError([], 'cancelled'))
  assert.throws(() => adopt(aggregate, { source: release }, { signal: cancel.signal }), /cancelled/)
  assert.equal(adopt(aggregate, { source: release }).kind, 'install')

  // A history directory moved behind a link is refused before any write, outside or inside.
  const linkedHistory = product()
  adopt(linkedHistory, { source: release })
  adopt(linkedHistory, { source: update })
  const historyDir = join(dirname(linkedHistory), 'skin.sync/history')
  const outsideHistory = join(temp, 'outside-history')
  cpSync(historyDir, outsideHistory, { recursive: true })
  rmSync(historyDir, { recursive: true })
  symlinkSync(outsideHistory, historyDir)
  const outsideBefore = snapshot(outsideHistory)
  const liveBefore = snapshot(join(dirname(linkedHistory), 'materialized'))
  for (const target of [{ source: release }, 'removed', 'previous'] as const) {
    assert.throws(() => adopt(linkedHistory, target), /must be a local directory/)
  }
  assert.deepEqual(snapshot(outsideHistory), outsideBefore)
  assert.deepEqual(snapshot(join(dirname(linkedHistory), 'materialized')), liveBefore)

  // A saved revision edited after the preview is refused; the entry and live copy are kept.
  const savedEdit = product()
  adopt(savedEdit, { source: release })
  adopt(savedEdit, { source: update })
  const savedDesign = join(dirname(savedEdit), 'skin.sync/history/1/materialized/design.json')
  const editSaved = {
    throwIfAborted() {
      if (!readFileSync(savedDesign, 'utf8').endsWith(' ')) {
        writeFileSync(savedDesign, `${readFileSync(savedDesign, 'utf8')} `)
      }
    },
  } as AbortSignal
  assert.throws(() => adopt(savedEdit, 'previous', { signal: editSaved }), /saved revision changed/)
  assert.ok(readFileSync(savedDesign, 'utf8').endsWith(' '))
  assert.equal(JSON.parse(readFileSync(savedEdit, 'utf8')).sourceVersion, '1.3.0')

  // An adapter remapping only the installed side changes the preview: drift is refused.
  const beforeSide = product()
  adopt(beforeSide, { source: release })
  const approvedId = planSkinChange(input(beforeSide, { source: update })).id
  const installedOnly: typeof syntheticAdapter = (readJson) => {
    const source = syntheticAdapter(readJson)
    if (source.sourceVersion !== '1.2.0') return source
    return { ...source, identity: { ...source.identity, displayName: 'Renamed' } }
  }
  assert.throws(
    () =>
      applySkinChange({
        ...input(beforeSide, { source: update }, { adapter: installedOnly }),
        plan: approvedId,
      }),
    /changed since the preview/,
  )

  // Restore uses the saved destination, whatever sits at the default directory name.
  const restoredNested = product()
  adopt(restoredNested, { source: release }, { directory: 'shared/materialized' })
  adopt(restoredNested, 'removed')
  writeFileSync(join(dirname(restoredNested), 'materialized'), 'unrelated\n')
  assert.equal(adopt(restoredNested, 'previous').kind, 'restore')
  assert.equal(readFileSync(join(dirname(restoredNested), 'materialized'), 'utf8'), 'unrelated\n')
  assert.ok(snapshot(join(dirname(restoredNested), 'shared/materialized')))

  // Repeated restores alternate revisions and keep every saved entry; cancelling changes nothing.
  const toggled = product()
  adopt(toggled, { source: release })
  adopt(toggled, { source: update })
  const entries = () => readdirSync(join(dirname(toggled), 'skin.sync/history')).sort()
  const version = () => JSON.parse(readFileSync(toggled, 'utf8')).sourceVersion
  const keptTree = snapshot(dirname(toggled))
  const stop = new AbortController()
  stop.abort()
  assert.throws(() => adopt(toggled, 'previous', { signal: stop.signal }))
  assert.deepEqual(snapshot(dirname(toggled)), keptTree)
  assert.equal(adopt(toggled, 'previous').kind, 'restore')
  assert.equal(version(), '1.2.0')
  assert.equal(adopt(toggled, 'previous').kind, 'restore')
  assert.equal(version(), '1.3.0')
  assert.deepEqual(entries(), ['1', '2', '3'])

  // A preview never overwrites an existing file.
  const previewed = product()
  writeFileSync(join(dirname(previewed), 'default.after.html'), 'product\n')
  const preview = cli('diff', previewed, release, '--preview', dirname(previewed))
  assert.notEqual(preview.status, 0)
  assert.equal(readFileSync(join(dirname(previewed), 'default.after.html'), 'utf8'), 'product\n')

  // An interrupt during CLI adoption ends with one whole revision and no staging left behind.
  for (const delay of [0, 20, 60]) {
    const interrupted = product()
    adopt(interrupted, { source: release })
    const installed = snapshot(dirname(interrupted))
    const id = planSkinChange(
      input(interrupted, { source: update }, { contexts: ['workspace', 'handout'] }),
    ).id
    const child = spawn(
      process.execPath,
      [resolve(here, 'sync-specimen.ts'), 'update', interrupted, update, '--plan', id],
      { stdio: 'ignore' },
    )
    const exited = once(child, 'exit')
    // Real delays: the interrupt must land at varied points of a real process; any landing
    // point must leave one whole revision, so the assertion does not depend on timing.
    await sleep(delay)
    child.kill('SIGINT')
    await exited
    const after = snapshot(dirname(interrupted))!
    assert.ok(!Object.keys(after).some((path) => path.includes('staging')))
    const version = JSON.parse(readFileSync(interrupted, 'utf8')).sourceVersion
    if (version === '1.2.0') assert.deepEqual(after, installed)
    else assert.equal(version, '1.3.0')
    assert.deepEqual(planSkinChange(input(interrupted, 'removed')).conflicts, [])
  }
  console.log('Sync edges: redirect, links, catalog drift, failed swap, restore and interrupts')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
