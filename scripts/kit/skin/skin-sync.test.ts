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
const live = join(product, 'materialized')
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
const tree = () => snapshot(product)
const neutralHtml = buildSpecimen(undefined, 'workspace').html

try {
  // Two synthetic releases, each a plain local copy; neither is a source repository.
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

  // Product-owned files beside the Skin, never touched by sync operations.
  mkdirSync(product)
  const productFiles = {
    'DESIGN.md': '---\nname: Product document\n---\n',
    'overrides.json': '{"tokens":{"spacing":{"unit":0.375}}}\n',
    'notes.txt': 'unrelated\n',
  }
  for (const [name, text] of Object.entries(productFiles)) writeFileSync(join(product, name), text)
  const assertProductFiles = () => {
    for (const [name, text] of Object.entries(productFiles))
      assert.equal(readFileSync(join(product, name), 'utf8'), text, name)
  }

  const install = planSkinChange(input({ source: v1 }))
  assert.equal(install.kind, 'install')
  assert.deepEqual(install.files.added, ['design.json', 'icon.svg', 'logo.svg'])
  adopt({ source: v1 })
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).sourceVersion, '1.2.0')
  const installed = tree()

  // C1: compare two revisions before adoption; previewing writes nothing.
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
  const [beforeHtml, afterHtml] = [
    renderSpecimen(workspace.before!),
    renderSpecimen(workspace.after),
  ]
  assert.match(beforeHtml, /class="outline-button"/)
  assert.match(afterHtml, /class="neutral-button"[\s\S]*/)
  assert.match(afterHtml, /--primary: #0b5d3b/)
  assert.ok(workspace.after.assets.icon?.startsWith(v2))

  // C2: a local edit to the synchronized copy is a conflict; nothing is replaced.
  writeFileSync(join(live, 'design.json'), `${readFileSync(join(live, 'design.json'), 'utf8')} `)
  const edited = tree()
  const conflicted = planSkinChange(input({ source: v2 }))
  assert.deepEqual(conflicted.conflicts, ['materialized/design.json: edited locally'])
  assert.throws(() => adopt({ source: v2 }), /local edits would be replaced/)
  assert.deepEqual(tree(), edited)
  cpSync(join(v1, 'design.json'), join(live, 'design.json'))
  assert.deepEqual(tree(), installed)

  // C2: drift since the preview and cancellation leave the copy whole.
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
  for (const steps of [1, 3, 5]) {
    // Cancel partway through the swap: every completed move is reverted.
    let remaining = steps
    const signal = {
      throwIfAborted() {
        if (remaining-- === 0) throw new Error('cancelled during swap')
      },
    } as AbortSignal
    assert.throws(() => adopt({ source: v2 }, { signal }), /cancelled during swap/)
    // Staged copies are set aside in skin.sync/discarded, never deleted; the rest is unchanged.
    const kept = Object.entries(tree()!).filter(([path]) => !path.includes('/discarded/'))
    assert.deepEqual(Object.fromEntries(kept), installed, `cancel after ${steps} moves`)
  }

  const adopted = adopt({ source: v2 })
  assert.equal(adopted.kind, 'update')
  const updated = tree()
  assert.equal(buildSpecimen(manifest, 'workspace').html, afterHtml)
  assertProductFiles()

  // C1: repeating the same update is a no-op.
  const again = planSkinChange(input({ source: v2 }))
  assert.equal(again.kind, 'unchanged')
  assert.deepEqual(
    [again.files, again.identity, again.bindings],
    [{ added: [], changed: [], removed: [] }, [], []],
  )
  assert.equal(adopt({ source: v2 }).kind, 'unchanged')
  assert.deepEqual(tree(), updated)

  // C3: the source releases are gone; a fresh process still builds from the local copy.
  rmSync(v1, { recursive: true })
  rmSync(v2, { recursive: true })
  const cli = resolve(here, 'build-specimen.ts')
  const build = () => {
    const child = spawnSync(process.execPath, [cli, 'workspace', manifest], {
      cwd: temp,
      encoding: 'utf8',
    })
    assert.equal(child.status, 0, child.stderr)
    return child.stdout
  }
  assert.equal(build(), afterHtml)

  // C3: precedence when a Product document and local overrides coexist with the Skin.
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
  assert.deepEqual(provenance(manifest), ['neutral', 'skin', 'document', 'overrides'])
  const shadowed = planSkinChange(input('previous', layers))
  assert.ok(!shadowed.identity.some(({ path }) => path === 'modes.light.colors.primary'))

  // C2: rollback restores the previous revision; restoring again re-applies the update.
  assert.equal(adopt('previous').kind, 'restore')
  const copy = (files: ReturnType<typeof tree>) =>
    Object.entries(files!).filter(([path]) => /^(skin\.json|materialized\/)/.test(path))
  assert.deepEqual(copy(tree()), copy(installed))
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).sourceVersion, '1.2.0')
  assert.match(build(), /class="outline-button"/)
  adopt('previous')
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).sourceVersion, '1.3.0')
  assert.equal(build(), afterHtml)

  // C2/C3: removal falls back to the neutral presentation and keeps unrelated files.
  const removal = planSkinChange(input('removed'))
  assert.equal(removal.kind, 'remove')
  assert.deepEqual(removal.unresolved, [])
  adopt('removed')
  assert.equal(snapshot(live), null)
  assert.equal(build(), neutralHtml)
  assert.deepEqual(provenance(undefined), ['neutral', 'neutral', 'document', 'overrides'])
  assertProductFiles()
  assert.equal(planSkinChange(input('removed')).kind, 'unchanged')
  adopt('previous')
  assert.equal(build(), afterHtml)

  // An unrecorded or edited copy is replaced only on request, and saved rather than deleted.
  writeFileSync(join(live, 'extra.json'), '{}')
  assert.throws(() => adopt('removed'), /extra\.json: added locally/)
  adopt('removed', { replaceLocalEdits: true })
  const history = snapshot(join(product, 'skin.sync/history'))!
  assert.ok(Object.keys(history).some((path) => path.endsWith('materialized/extra.json')))
  assertProductFiles()

  // The specimen CLI previews without writing, then adopts only with the previewed id.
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
  assert.equal(build(), afterHtml)
  console.log('Sync: preview, adoption, conflicts, cancellation, rollback and removal')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
