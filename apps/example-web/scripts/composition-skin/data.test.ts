import assert from 'node:assert/strict'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { skinLayout, stageGeneration } from '../../../../scripts/kit/skin/skin-state.ts'
import { readSkinTree } from '../../../../scripts/kit/skin/skin-tree.ts'
import { loadCompositionSkins } from './data.ts'

test('builds the active local Skin and returns to Native after removal', () => {
  const temp = mkdtempSync(join(tmpdir(), 'composition-skin-'))
  const product = join(temp, 'product')
  const source = join(temp, 'release')
  const manifest = join(product, 'manifest.json')
  const fixture = join(dirname(fileURLToPath(import.meta.url)), 'materialized')
  const css: Parameters<typeof loadCompositionSkins>[0] = (identity) => JSON.stringify(identity)

  try {
    mkdirSync(product)
    cpSync(fixture, source, { recursive: true })
    cpSync(fixture, join(product, 'materialized'), { recursive: true })
    writeFileSync(
      manifest,
      JSON.stringify({ schemaVersion: 1, sourceVersion: '1.0.0', directory: 'materialized' }),
    )
    const layout = skinLayout(manifest)
    function publish(number: number, version?: string) {
      const staged = stageGeneration(
        layout,
        version ? { source, sourceVersion: version, tree: readSkinTree(source) } : undefined,
      )
      renameSync(staged.bundle, join(product, `manifest.json.skin-${number}`))
      rmSync(staged.scratch, { recursive: true })
    }
    function build() {
      return loadCompositionSkins(css, manifest)
    }

    assert.match(build().css, /#853b22/)
    publish(1, '1.0.0')
    const first = build()
    assert.match(first.css, /#853b22/)
    assert.equal(first.skins.full?.contexts.home.bindings.templates.page, 'shaped')
    assert.equal(first.skins.partial?.contexts.home.bindings.components.select, 'native')
    assert.equal(first.skins.native.contexts.home.bindings.templates.page, 'native')

    const designPath = join(source, 'design.json')
    const design = JSON.parse(readFileSync(designPath, 'utf8'))
    design.release = '1.1.0'
    design.surfaces.home.light.primary = '#123456'
    writeFileSync(designPath, JSON.stringify(design))
    publish(2, '1.1.0')
    rmSync(source, { recursive: true })
    const updated = build()
    assert.match(updated.css, /#123456/)
    assert.doesNotMatch(updated.css, /#853b22/)
    assert.equal(updated.skins.full?.contexts.home.bindings.templates.page, 'shaped')

    publish(3)
    const removed = build()
    assert.deepEqual(Object.keys(removed.skins), ['native'])
    assert.equal(removed.css, '')
    assert.deepEqual(loadCompositionSkins(css), removed)
    rmSync(join(product, 'manifest.json.skin-2', 'manifest.json'))
    rmSync(join(product, 'manifest.json.skin-3'), { recursive: true })
    assert.throws(() => build(), /missing manifest/)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
