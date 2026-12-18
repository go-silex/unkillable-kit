import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSpecimen, renderSpecimen, specimenCatalog } from './build-specimen.ts'
import { resolveLocalSkin } from './local-skin.ts'
import {
  applySkinChange,
  installedSkinManifest,
  planSkinChange,
  type SkinChangeInput,
  type SkinTarget,
} from './skin-sync.ts'
import { snapshot } from './skin-tree.ts'
import { report } from './sync-specimen.ts'
import { syntheticAdapter } from './synthetic-adapter.ts'

const here = dirname(fileURLToPath(import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'kit-skin-sync-'))
const product = join(temp, 'product')
const manifest = join(product, 'skin.json')
const input = (target: SkinTarget, extra: Partial<SkinChangeInput> = {}): SkinChangeInput => ({
  manifestPath: manifest,
  target,
  adapter: syntheticAdapter,
  catalog: specimenCatalog,
  contexts: ['workspace', 'handout'],
  ...extra,
})
const adopt = (
  target: SkinTarget,
  extra: { replaceLocalEdits?: boolean; signal?: AbortSignal } = {},
) => applySkinChange({ ...input(target), plan: planSkinChange(input(target)).id, ...extra })
const active = () => installedSkinManifest(manifest)!
const copy = () => join(dirname(active()), 'copy')
const version = () => JSON.parse(readFileSync(active(), 'utf8')).sourceVersion
const tree = () => snapshot(product)
const neutralHtml = buildSpecimen(undefined, 'workspace').html

try {
  const v1 = join(temp, 'release-1.2.0')
  const v2 = join(temp, 'release-1.3.0')
  cpSync(join(here, 'fixture/materialized'), v1, { recursive: true })
  cpSync(v1, v2, { recursive: true })
  const design = JSON.parse(readFileSync(join(v2, 'design.json'), 'utf8'))
  design.sourceVersion = '1.3.0'
  design.entries[0].modes.light.primary = '#0b5d3b'
  design.slots.components = []
  delete design.assets.logo
  writeFileSync(join(v2, 'design.json'), JSON.stringify(design))
  rmSync(join(v2, 'logo.svg'))
  writeFileSync(
    join(v2, 'icon.svg'),
    `${readFileSync(join(v1, 'icon.svg'), 'utf8')}<!-- 1.3.0 -->\n`,
  )
  writeFileSync(join(v2, 'guidance.md'), '# Guidance\n\nUse the outline button sparingly.\n')
  mkdirSync(product)
  const productFiles = {
    'DESIGN.md': 'Product document\n',
    'overrides.json': '{"tokens":{"spacing":{"unit":0.375}}}\n',
    'notes.txt': 'unrelated\n',
  }
  for (const [name, text] of Object.entries(productFiles)) writeFileSync(join(product, name), text)
  const assertProductFiles = () => {
    for (const [name, text] of Object.entries(productFiles))
      assert.equal(readFileSync(join(product, name), 'utf8'), text)
  }
  const rawBefore = snapshot(manifest)
  const install = planSkinChange(input({ source: v1 }))
  assert.equal(install.kind, 'install')
  assert.deepEqual(install.files.added, ['design.json', 'icon.svg', 'logo.svg'])
  adopt({ source: v1 })
  assert.equal(snapshot(manifest), rawBefore)
  assert.equal(version(), '1.2.0')
  const installed = tree()

  // C1: preview keeps Product untouched and reports visual and file changes.
  const update = planSkinChange(input({ source: v2 }))
  assert.deepEqual(tree(), installed)
  assert.equal(update.kind, 'update')
  assert.equal(`${update.from} -> ${update.to}`, '1.2.0 -> 1.3.0')
  assert.deepEqual(update.files, {
    added: ['guidance.md'],
    changed: ['design.json', 'icon.svg'],
    removed: ['logo.svg'],
  })
  assert.deepEqual(
    update.identity.filter(({ context }) => context === 'workspace').map(({ path }) => path),
    ['assets.logo', 'modes.light.colors.primary'],
  )
  assert.deepEqual(update.bindings, [
    { slot: 'components.button', before: 'outline-button', after: 'neutral-button' },
  ])
  assert.deepEqual(update.unresolved, [
    'assets.logo',
    'components.button',
    'components.input',
    'templates.summary',
  ])
  const workspace = update.preview.find(({ context }) => context === 'workspace')!
  const beforeHtml = renderSpecimen(workspace.before!)
  const afterHtml = renderSpecimen(workspace.after)
  assert.match(beforeHtml, /class="outline-button"/)
  assert.match(afterHtml, /class="neutral-button"/)
  assert.match(afterHtml, /--primary: #0b5d3b/)
  assert.ok(workspace.after.assets.icon?.startsWith(v2))

  // C2: local changes and stale previews are refused.
  const localDesign = join(copy(), 'design.json')
  writeFileSync(localDesign, `${readFileSync(localDesign, 'utf8')} `)
  assert.ok(
    planSkinChange(input({ source: v2 })).conflicts.some((conflict) =>
      conflict.includes('design.json'),
    ),
  )
  assert.throws(() => adopt({ source: v2 }), /local edits would be replaced/)
  cpSync(join(v1, 'design.json'), localDesign)
  const stale = planSkinChange(input({ source: v2 })).id
  writeFileSync(join(v2, 'guidance.md'), '# Guidance\n\nUse the outline button rarely.\n')
  assert.throws(
    () => applySkinChange({ ...input({ source: v2 }), plan: stale }),
    /changed since the preview/,
  )
  const cancelled = new AbortController()
  cancelled.abort()
  assert.throws(() => adopt({ source: v2 }, { signal: cancelled.signal }), /abort/i)
  assert.deepEqual(tree(), installed)
  assert.equal(adopt({ source: v2 }).kind, 'update')
  assert.equal(snapshot(manifest), rawBefore)
  assert.equal(buildSpecimen(manifest, 'workspace').html, afterHtml)
  assertProductFiles()
  const updated = tree()
  const again = planSkinChange(input({ source: v2 }))
  assert.equal(again.kind, 'unchanged')
  assert.deepEqual(
    [again.files, again.identity, again.bindings],
    [{ added: [], changed: [], removed: [] }, [], []],
  )
  assert.equal(adopt({ source: v2 }).kind, 'unchanged')
  assert.deepEqual(tree(), updated)

  // C3: builds and restores do not require the source releases.
  rmSync(v1, { recursive: true })
  rmSync(v2, { recursive: true })
  const build = () => {
    const child = spawnSync(
      process.execPath,
      [resolve(here, 'build-specimen.ts'), 'workspace', manifest],
      { cwd: temp, encoding: 'utf8' },
    )
    assert.equal(child.status, 0, child.stderr)
    return child.stdout
  }
  assert.equal(build(), afterHtml)
  const layers = {
    document: {
      modes: { light: { colors: { primary: '#5b2a86' } } },
      tokens: { spacing: { unit: 0.3 } },
    },
    overrides: JSON.parse(productFiles['overrides.json']),
  }
  const provenance = (manifestPath?: string) => {
    const { identity } = resolveLocalSkin({
      manifestPath,
      adapter: syntheticAdapter,
      catalog: specimenCatalog,
      context: 'workspace',
      ...layers,
    })
    return [
      'tokens.radii.base',
      'modes.light.colors.background',
      'modes.light.colors.primary',
      'tokens.spacing.unit',
    ].map((path) => identity.provenance[path])
  }
  assert.deepEqual(provenance(active()), ['neutral', 'skin', 'document', 'overrides'])
  assert.ok(
    !planSkinChange(input('previous', layers)).identity.some(
      ({ path }) => path === 'modes.light.colors.primary',
    ),
  )
  assert.equal(adopt('previous').kind, 'restore')
  assert.equal(version(), '1.2.0')
  assert.match(build(), /class="outline-button"/)
  adopt('previous')
  assert.equal(version(), '1.3.0')
  assert.equal(build(), afterHtml)
  assert.equal(planSkinChange(input('removed')).kind, 'remove')
  adopt('removed')
  assert.equal(installedSkinManifest(manifest), undefined)
  assert.equal(build(), neutralHtml)
  assert.deepEqual(provenance(undefined), ['neutral', 'neutral', 'document', 'overrides'])
  assert.equal(planSkinChange(input('removed')).kind, 'unchanged')
  adopt('previous')
  assert.equal(build(), afterHtml)
  writeFileSync(join(copy(), 'extra.json'), '{}')
  assert.throws(() => adopt('removed'), /extra\.json/)
  adopt('removed', { replaceLocalEdits: true })
  assertProductFiles()

  const sync = (...args: string[]) => {
    const child = spawnSync(process.execPath, [resolve(here, 'sync-specimen.ts'), ...args], {
      cwd: temp,
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    return child.stdout
  }
  const removed = tree()
  const restore = planSkinChange(input('previous'))
  assert.equal(
    sync('restore', manifest),
    `${report(restore)}Nothing written. Adopt with --plan ${restore.id}\n`,
  )
  assert.deepEqual(tree(), removed)
  assert.match(sync('restore', manifest, '--plan', restore.id), /restore done\n$/)
  assert.equal(readFileSync(join(copy(), 'extra.json'), 'utf8'), '{}')
  assert.equal(snapshot(manifest), rawBefore)
  console.log('Sync: preview, adoption, conflicts, cancellation, rollback and removal')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
