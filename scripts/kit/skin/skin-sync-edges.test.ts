import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { specimenCatalog } from './build-specimen.ts'
import {
  applySkinChange,
  installedSkinManifest,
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
const product = (name = 'skin.json') => {
  const root = join(temp, `product-${++count}`)
  mkdirSync(root)
  return join(root, name)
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
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [resolve(here, 'sync-specimen.ts'), ...args], { encoding: 'utf8' })

try {
  cpSync(join(here, 'fixture/materialized'), release, { recursive: true })
  const update = join(temp, 'update')
  cpSync(release, update, { recursive: true })
  const design = JSON.parse(readFileSync(join(update, 'design.json'), 'utf8'))
  writeFileSync(join(update, 'design.json'), JSON.stringify({ ...design, sourceVersion: '1.3.0' }))

  // A Product manifest is input, not a destination for sync writes.
  const raw = product()
  cpSync(join(here, 'fixture/skin.json'), raw)
  cpSync(release, join(dirname(raw), 'materialized'), { recursive: true })
  const rawBefore = readFileSync(raw, 'utf8')
  adopt(raw, { source: update })
  assert.equal(readFileSync(raw, 'utf8'), rawBefore)
  assert.equal(JSON.parse(readFileSync(installedSkinManifest(raw)!, 'utf8')).sourceVersion, '1.3.0')
  adopt(raw, 'removed')
  assert.equal(readFileSync(raw, 'utf8'), rawBefore)
  assert.equal(installedSkinManifest(raw), undefined)
  assert.equal(
    readFileSync(join(dirname(raw), 'materialized/design.json'), 'utf8'),
    readFileSync(join(release, 'design.json'), 'utf8'),
  )

  const catalogued = product()
  const stale = planSkinChange(input(catalogued, { source: release })).id
  const catalog = structuredClone(specimenCatalog)
  catalog.components.input.neutral = 'plain-input'
  assert.throws(
    () => applySkinChange({ ...input(catalogued, { source: release }, { catalog }), plan: stale }),
    /changed since the preview/,
  )

  // An installed copy changed during staging invalidates the plan.
  const raced = product()
  adopt(raced, { source: release })
  const racedDesign = join(dirname(installedSkinManifest(raced)!), 'copy/design.json')
  const editDuringStaging = {
    throwIfAborted() {
      if (!readFileSync(racedDesign, 'utf8').endsWith(' '))
        writeFileSync(racedDesign, `${readFileSync(racedDesign, 'utf8')} `)
    },
  } as AbortSignal
  assert.throws(
    () => adopt(raced, { source: update }, { signal: editDuringStaging }),
    /changed|edited/i,
  )
  assert.ok(readFileSync(racedDesign, 'utf8').endsWith(' '))
  assert.equal(
    JSON.parse(readFileSync(installedSkinManifest(raced)!, 'utf8')).sourceVersion,
    '1.2.0',
  )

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

  // Restore toggles the immediately preceding committed generation, including removal.
  const toggled = product('record.json')
  adopt(toggled, { source: release })
  assert.equal(adopt(toggled, 'previous').kind, 'restore')
  assert.equal(installedSkinManifest(toggled), undefined)
  adopt(toggled, 'previous')
  assert.equal(
    JSON.parse(readFileSync(installedSkinManifest(toggled)!, 'utf8')).sourceVersion,
    '1.2.0',
  )
  adopt(toggled, { source: update })
  adopt(toggled, 'previous')
  assert.equal(
    JSON.parse(readFileSync(installedSkinManifest(toggled)!, 'utf8')).sourceVersion,
    '1.2.0',
  )
  adopt(toggled, 'previous')
  assert.equal(
    JSON.parse(readFileSync(installedSkinManifest(toggled)!, 'utf8')).sourceVersion,
    '1.3.0',
  )
  adopt(toggled, 'removed')
  assert.equal(adopt(toggled, 'removed').kind, 'unchanged')
  adopt(toggled, 'previous')
  assert.equal(
    JSON.parse(readFileSync(installedSkinManifest(toggled)!, 'utf8')).sourceVersion,
    '1.3.0',
  )
  assert.ok(readdirSync(dirname(toggled)).includes('record.json.skin-1'))

  const previewed = product()
  writeFileSync(join(dirname(previewed), 'default.after.html'), 'product\n')
  assert.notEqual(cli('diff', previewed, release, '--preview', dirname(previewed)).status, 0)
  assert.equal(readFileSync(join(dirname(previewed), 'default.after.html'), 'utf8'), 'product\n')

  // Interrupts may occur on either side of atomic publication, never in between.
  for (const delay of [0, 20, 60]) {
    const interrupted = product()
    adopt(interrupted, { source: release })
    const before = snapshot(dirname(interrupted))
    const id = planSkinChange(
      input(interrupted, { source: update }, { contexts: ['workspace', 'handout'] }),
    ).id
    const child = spawn(
      process.execPath,
      [resolve(here, 'sync-specimen.ts'), 'update', interrupted, update, '--plan', id],
      { stdio: 'ignore' },
    )
    const exited = once(child, 'exit')
    await sleep(delay)
    child.kill('SIGINT')
    await exited
    const version = JSON.parse(
      readFileSync(installedSkinManifest(interrupted)!, 'utf8'),
    ).sourceVersion
    if (version === '1.2.0') assert.deepEqual(snapshot(dirname(interrupted)), before)
    else assert.equal(version, '1.3.0')
    assert.deepEqual(planSkinChange(input(interrupted, 'removed')).conflicts, [])
    assert.ok(!readdirSync(dirname(interrupted)).some((name) => name.startsWith('.kit-skin-')))
  }
  console.log('Sync edges: input preservation, drift, restore and interrupts')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
