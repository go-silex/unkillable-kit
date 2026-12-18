import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSpecimen, renderSpecimen, specimenCatalog } from './build-specimen.ts'
import { resolveLocalSkin } from './local-skin.ts'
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
  chmodSync(v1, 0o700)
  cpSync(v1, v2, { recursive: true })
  chmodSync(v2, 0o700)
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
  const gitDir = join(temp, 'product.git')
  const git = (...args: string[]) => {
    const result = spawnSync('git', [`--git-dir=${gitDir}`, `--work-tree=${product}`, ...args], {
      cwd: product,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const init = spawnSync('git', ['init', '-q', '--separate-git-dir', gitDir, product], {
    cwd: temp,
    encoding: 'utf8',
  })
  assert.equal(init.status, 0, init.stderr)
  rmSync(join(product, '.git')) // The fixture compares only Product files, not Git metadata.
  git('config', 'user.email', 'fixture@example.test')
  git('config', 'user.name', 'Fixture')
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'Snapshot')
    return git('rev-parse', 'HEAD')
  }
  const rawBefore = snapshot(manifest)
  const install = planSkinChange(input({ source: v1 }))
  assert.equal(install.kind, 'install')
  assert.deepEqual(install.files.added, ['design.json', 'icon.svg', 'logo.svg'])
  adopt({ source: v1 })
  assert.equal(snapshot(manifest), rawBefore)
  assert.equal(version(), '1.2.0')
  const installed = tree()
  const firstCommit = commit()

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

  const secondCommit = commit()
  writeFileSync(join(copy(), 'extra.json'), '{}')
  assert.throws(() => adopt('removed'), /extra\.json/)
  rmSync(join(copy(), 'extra.json'))

  // C3: committed snapshots build without the source releases.
  const savedReleases = join(temp, 'saved-releases')
  mkdirSync(savedReleases)
  cpSync(v1, join(savedReleases, 'v1'), { recursive: true })
  cpSync(v2, join(savedReleases, 'v2'), { recursive: true })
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
    !planSkinChange(input('removed', layers)).identity.some(
      ({ path }) => path === 'modes.light.colors.primary',
    ),
  )
  for (const [revision, expected, saved] of [
    [firstCommit, /class="outline-button"/, 'v1'],
    [secondCommit, /class="neutral-button"/, 'v2'],
  ] as const) {
    for (const mask of [0o022, 0o077]) {
      const checkout = join(temp, `checkout-${revision}-${mask}`)
      const previousMask = process.umask(mask)
      try {
        const clone = spawnSync(
          'git',
          ['clone', '-q', '--no-hardlinks', '--no-checkout', gitDir, checkout],
          { cwd: temp, encoding: 'utf8' },
        )
        assert.equal(clone.status, 0, clone.stderr)
        const checkoutResult = spawnSync('git', ['checkout', '-q', '--detach', revision], {
          cwd: checkout,
          encoding: 'utf8',
        })
        assert.equal(checkoutResult.status, 0, checkoutResult.stderr)
      } finally {
        process.umask(previousMask)
      }
      assert.equal(existsSync(v1), false)
      assert.equal(existsSync(v2), false)
      const checkoutManifest = join(checkout, 'skin.json')
      const child = spawnSync(
        process.execPath,
        [resolve(here, 'build-specimen.ts'), 'workspace', checkoutManifest],
        { cwd: temp, encoding: 'utf8' },
      )
      assert.equal(child.status, 0, child.stderr)
      assert.match(child.stdout, expected)
      const disposable = join(temp, `disposable-${revision}-${mask}`)
      cpSync(join(savedReleases, saved), disposable, { recursive: true })
      const checkoutInput = (target: SkinTarget) => ({
        ...input(target),
        manifestPath: checkoutManifest,
      })
      const activeManifest = installedSkinManifest(checkoutManifest)!
      const beforeUpdate = snapshot(dirname(activeManifest))
      const same = checkoutInput({ source: disposable })
      const plan = planSkinChange(same)
      assert.equal(plan.kind, 'unchanged')
      assert.equal(applySkinChange({ ...same, plan: plan.id }).kind, 'unchanged')
      assert.equal(installedSkinManifest(checkoutManifest), activeManifest)
      assert.deepEqual(snapshot(dirname(activeManifest)), beforeUpdate)
      const remove = checkoutInput('removed')
      assert.equal(applySkinChange({ ...remove, plan: planSkinChange(remove).id }).kind, 'remove')
      assert.equal(installedSkinManifest(checkoutManifest), undefined)
      for (const [name, text] of Object.entries(productFiles))
        assert.equal(readFileSync(join(checkout, name), 'utf8'), text)
      rmSync(disposable, { recursive: true })
    }
  }
  assert.equal(planSkinChange(input('removed')).kind, 'remove')
  adopt('removed')
  assert.equal(installedSkinManifest(manifest), undefined)
  assert.equal(build(), neutralHtml)
  assert.deepEqual(provenance(undefined), ['neutral', 'neutral', 'document', 'overrides'])
  assert.equal(planSkinChange(input('removed')).kind, 'unchanged')
  assertProductFiles()
  assert.equal(snapshot(manifest), rawBefore)
  console.log('Sync: preview, adoption, conflicts, cancellation, committed versions and removal')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
