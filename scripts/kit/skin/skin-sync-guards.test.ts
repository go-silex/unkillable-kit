import assert from 'node:assert/strict'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { specimenCatalog } from './build-specimen.ts'
import { installedSkinManifest } from './skin-state.ts'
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
const adopt = (
  manifestPath: string,
  target: SkinTarget,
  extra: Partial<SkinChangeInput> & { signal?: AbortSignal } = {},
) =>
  applySkinChange({
    ...input(manifestPath, target, extra),
    plan: planSkinChange(input(manifestPath, target, extra)).id,
    ...extra,
  })
const version = (manifest: string) =>
  JSON.parse(readFileSync(installedSkinManifest(manifest)!, 'utf8')).sourceVersion
const hasNewBundle = (existing: Set<string>) =>
  readdirSync(temp).some(
    (name) =>
      name.startsWith('.kit-skin-') &&
      !existing.has(name) &&
      existsSync(join(temp, name, 'bundle', 'state.json')),
  )

try {
  cpSync(join(here, 'fixture/materialized'), release, { recursive: true })
  const update = join(temp, 'update')
  cpSync(release, update, { recursive: true })
  const design = JSON.parse(readFileSync(join(update, 'design.json'), 'utf8'))
  writeFileSync(join(update, 'design.json'), JSON.stringify({ ...design, sourceVersion: '1.3.0' }))

  // A real abort at the last publication checkpoint leaves the active generation intact.
  const cancelled = product()
  adopt(cancelled, { source: release })
  const before = snapshot(dirname(cancelled))
  const controller = new AbortController()
  const beforeScratch = new Set(readdirSync(temp))
  const stop = {
    throwIfAborted() {
      if (hasNewBundle(beforeScratch)) controller.abort(new Error('cancelled before commit'))
      controller.signal.throwIfAborted()
    },
  } as AbortSignal
  assert.throws(
    () => adopt(cancelled, { source: update }, { signal: stop }),
    /cancelled before commit/,
  )
  assert.equal(controller.signal.aborted, true)
  assert.deepEqual(snapshot(dirname(cancelled)), before)
  assert.equal(version(cancelled), '1.2.0')
  assert.equal(adopt(cancelled, { source: update }).kind, 'update')
  assert.equal(version(cancelled), '1.3.0')
  // Reserve the next generation only at the publish checkpoint, after final inspection.
  const reserved = product()
  adopt(reserved, { source: release })
  const destination = join(dirname(reserved), 'skin.json.skin-2')
  const originalManifest = installedSkinManifest(reserved)!
  const reservationScratch = new Set(readdirSync(temp))
  let claimed = false
  const reserve = {
    throwIfAborted() {
      if (!claimed && hasNewBundle(reservationScratch)) {
        claimed = true
        mkdirSync(destination)
        writeFileSync(join(destination, 'third-party.txt'), 'do not replace\n')
      }
    },
  } as AbortSignal
  assert.throws(
    () => adopt(reserved, { source: update }, { signal: reserve }),
    /exist|publication|changed/i,
  )
  assert.equal(claimed, true)
  assert.equal(readFileSync(join(destination, 'third-party.txt'), 'utf8'), 'do not replace\n')
  assert.equal(JSON.parse(readFileSync(originalManifest, 'utf8')).sourceVersion, '1.2.0')
  // An empty directory still belongs to whoever reserved the generation number.
  const empty = product()
  const emptyPath = join(dirname(empty), 'skin.json.skin-1')
  mkdirSync(emptyPath)
  const reservedInode = lstatSync(emptyPath).ino
  assert.throws(() => adopt(empty, { source: release }), /publication/)
  assert.equal(lstatSync(emptyPath).ino, reservedInode)
  assert.deepEqual(readdirSync(emptyPath), [])
  // A second adopter can win publication, but cannot leave a mixed or duplicate generation.
  const competing = product()
  adopt(competing, { source: release })
  const raceInput = input(competing, { source: update })
  const raceId = planSkinChange(raceInput).id
  const raceScratch = new Set(readdirSync(temp))
  let published = false
  const competitor = {
    throwIfAborted() {
      if (!published && hasNewBundle(raceScratch)) {
        published = true
        applySkinChange({ ...raceInput, plan: raceId })
      }
    },
  } as AbortSignal
  assert.throws(
    () => applySkinChange({ ...raceInput, plan: raceId, signal: competitor }),
    /changed since the preview/,
  )
  assert.equal(version(competing), '1.3.0')
  assert.deepEqual(readdirSync(dirname(competing)).sort(), ['skin.json.skin-1', 'skin.json.skin-2'])
  // Legacy .sync paths are unrelated Product data, including links.
  const linked = product()
  const outside = join(temp, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'untouched\n')
  symlinkSync(outside, join(dirname(linked), 'skin.sync'))
  adopt(linked, { source: release })
  adopt(linked, { source: update })
  adopt(linked, 'removed')
  assert.ok(lstatSync(join(dirname(linked), 'skin.sync')).isSymbolicLink())
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'untouched\n')
  if (process.getuid?.() !== 0) {
    // A writable Product alone is insufficient when private sibling staging is unavailable.
    const parent = join(temp, 'sealed-parent')
    const root = join(parent, 'product')
    mkdirSync(root, { recursive: true })
    chmodSync(parent, 0o555)
    try {
      assert.throws(() => adopt(join(root, 'skin.json'), { source: release }), /EACCES|permission/i)
      assert.deepEqual(readdirSync(root), [])
    } finally {
      chmodSync(parent, 0o755)
    }
  }
  // Owner-executable edits count as local drift and are not silently replaced.
  const drift = product()
  adopt(drift, { source: release })
  const file = join(dirname(installedSkinManifest(drift)!), 'copy/design.json')
  const originalMode = lstatSync(file).mode & 0o777
  chmodSync(file, originalMode ^ 0o100)
  assert.ok(
    planSkinChange(input(drift, { source: update })).conflicts.some((conflict) =>
      conflict.includes('design.json'),
    ),
  )
  assert.throws(() => adopt(drift, { source: update }), /local edits/)
  assert.equal(lstatSync(file).mode & 0o777, originalMode ^ 0o100)
  // Permissions are part of approval even when the source bytes and presentation do not change.
  const permissionSource = join(temp, 'permission-source')
  cpSync(release, permissionSource, { recursive: true })
  chmodSync(permissionSource, 0o700)
  const permissionProduct = product()
  const permissionInput = input(permissionProduct, { source: permissionSource })
  const permissionId = planSkinChange(permissionInput).id
  chmodSync(permissionSource, 0o755)
  assert.throws(
    () => applySkinChange({ ...permissionInput, plan: permissionId }),
    /changed since the preview/,
  )
  assert.deepEqual(readdirSync(dirname(permissionProduct)), [])
  // An installed mode change during staging invalidates the approval too.
  const liveProduct = product()
  adopt(liveProduct, { source: release })
  const liveFile = join(dirname(installedSkinManifest(liveProduct)!), 'copy/design.json')
  const liveInput = input(liveProduct, { source: update })
  const liveId = planSkinChange(liveInput).id
  const liveScratch = new Set(readdirSync(temp))
  let changed = false
  const changeBeforePublish = {
    throwIfAborted() {
      if (!changed && hasNewBundle(liveScratch)) {
        changed = true
        chmodSync(liveFile, (lstatSync(liveFile).mode & 0o777) ^ 0o040)
      }
    },
  } as AbortSignal
  assert.throws(
    () => applySkinChange({ ...liveInput, plan: liveId, signal: changeBeforePublish }),
    /changed since the preview/,
  )
  assert.equal(changed, true)
  assert.equal(version(liveProduct), '1.2.0')
  // Published wrappers and metadata remain readable under a restrictive umask; payload modes survive.
  const restrictedSource = join(temp, 'restricted-source')
  cpSync(release, restrictedSource, { recursive: true })
  chmodSync(restrictedSource, 0o700)
  const restricted = product()
  const oldUmask = process.umask(0o077)
  try {
    adopt(restricted, { source: restrictedSource })
  } finally {
    process.umask(oldUmask)
  }
  const bundle = dirname(installedSkinManifest(restricted)!)
  assert.equal(lstatSync(bundle).mode & 0o777, 0o755)
  assert.equal(lstatSync(join(bundle, 'state.json')).mode & 0o777, 0o644)
  assert.equal(lstatSync(join(bundle, 'manifest.json')).mode & 0o777, 0o644)
  assert.equal(lstatSync(join(bundle, 'copy')).mode & 0o777, 0o700)
  // Read-only content needs no cleanup to cancel an adoption or to retry it.
  const readOnlySource = join(temp, 'read-only-source')
  cpSync(release, readOnlySource, { recursive: true })
  const nested = join(readOnlySource, 'nested')
  mkdirSync(nested)
  writeFileSync(join(nested, 'keep.txt'), 'read only')
  chmodSync(nested, 0o555)
  const readOnlyProduct = product()
  adopt(readOnlyProduct, { source: readOnlySource })
  adopt(readOnlyProduct, 'removed')
  const adoptionScratch = new Set(readdirSync(temp))
  const cancelAdoption = {
    throwIfAborted() {
      if (hasNewBundle(adoptionScratch)) throw new Error('adoption cancelled')
    },
  } as AbortSignal
  try {
    assert.throws(
      () => adopt(readOnlyProduct, { source: readOnlySource }, { signal: cancelAdoption }),
      /adoption cancelled/,
    )
    assert.equal(installedSkinManifest(readOnlyProduct), undefined)
    adopt(readOnlyProduct, { source: readOnlySource })
    const restored = dirname(installedSkinManifest(readOnlyProduct)!)
    assert.equal(lstatSync(join(restored, 'copy/nested')).mode & 0o777, 0o555)
  } finally {
    // Fixture cleanup (not sync) makes its intentionally read-only directories writable.
    chmodSync(nested, 0o755)
    for (const name of readdirSync(temp).filter((entry) => entry.startsWith('.kit-skin-'))) {
      const staged = join(temp, name, 'bundle/copy/nested')
      if (existsSync(staged)) chmodSync(staged, 0o755)
    }
    for (const name of ['skin.json.skin-1', 'skin.json.skin-3']) {
      const retained = join(dirname(readOnlyProduct), name, 'copy/nested')
      if (existsSync(retained)) chmodSync(retained, 0o755)
    }
  }
  // An adapter remapping only the installed revision's asset is preview drift.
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
  console.log('Sync guards: atomic reservation, cancellation, modes and assets')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
