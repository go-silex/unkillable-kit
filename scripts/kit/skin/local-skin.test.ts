import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import '../../../apps/example-web/scripts/composition-skin/data.test.ts'
import { visualIdentityCss } from '../../../packages/ui/src/visual-identity'
import { buildSpecimen } from './build-specimen'
import './skin-sync.test.ts'
import './skin-sync-edges.test.ts'
import './skin-sync-guards.test.ts'

const here = dirname(fileURLToPath(import.meta.url))
const temp = mkdtempSync(join(tmpdir(), 'kit-skin-'))
const fixture = join(temp, 'relocated')
const manifest = join(fixture, 'skin.json')
const designPath = join(fixture, 'materialized/design.json')
const readDesign = () => JSON.parse(readFileSync(designPath, 'utf8'))
const writeDesign = (value: unknown) => writeFileSync(designPath, JSON.stringify(value))
const readManifest = () => JSON.parse(readFileSync(manifest, 'utf8'))
const writeManifest = (value: unknown) => writeFileSync(manifest, JSON.stringify(value))

try {
  cpSync(join(here, 'fixture'), fixture, { recursive: true })
  const design = readDesign()
  const originalManifest = readManifest()
  const contexts = ['workspace', 'handout'] as const
  const modes = ['light', 'dark'] as const
  const roles = ['background', 'foreground', 'primary', 'primary-foreground'] as const

  for (const context of contexts) {
    const result = buildSpecimen(manifest, context)
    const entry = design.entries.find((item: { context: string }) => item.context === context)
    assert.equal(result.identity.displayName, design.name)
    assert.deepEqual(result.identity.tokens.typography.sans, design.fontFamilies)
    assert.deepEqual(result.identity.assets, { logo: 'logo.svg', icon: 'icon.svg' })
    assert.deepEqual(result.bindings, {
      components: { button: 'outline-button', input: 'neutral-input' },
      templates: { panel: 'framed-panel', summary: 'neutral-summary' },
    })
    assert.deepEqual(result.gaps, ['components.input', 'templates.summary'])
    assert.equal(
      readFileSync(result.assets.logo!, 'utf8'),
      readFileSync(join(fixture, 'materialized/logo.svg'), 'utf8'),
    )
    assert.equal(
      readFileSync(result.assets.icon!, 'utf8'),
      readFileSync(join(fixture, 'materialized/icon.svg'), 'utf8'),
    )
    for (const mode of modes)
      for (const role of roles) {
        assert.equal(
          result.identity.modes[mode].colors[role],
          entry.modes[mode][role],
          `${context} ${mode} ${role}`,
        )
        assert.equal(result.identity.provenance[`modes.${mode}.colors.${role}`], 'skin')
      }
    const overridden = buildSpecimen(manifest, context, { tokens: { spacing: { unit: 0.375 } } })
    const expected = structuredClone(result.identity)
    expected.tokens.spacing.unit = 0.375
    expected.provenance['tokens.spacing.unit'] = 'overrides'
    assert.deepEqual(overridden.identity, expected)
    assert.deepEqual(overridden.bindings, result.bindings)
    assert.deepEqual(overridden.assets, result.assets)
  }
  console.log('C1: contexts, modes, literal identity, assets, bindings and isolated override')

  const neutral = buildSpecimen(undefined, 'workspace')
  assert.deepEqual(neutral.bindings, {
    components: { button: 'neutral-button', input: 'neutral-input' },
    templates: { panel: 'neutral-panel', summary: 'neutral-summary' },
  })
  assert.deepEqual(neutral.gaps, [])
  assert.ok(neutral.html.includes(visualIdentityCss(neutral.identity)))
  rmSync(join(fixture, 'materialized/icon.svg'))
  const partial = structuredClone(design)
  partial.slots.components = []
  delete partial.assets.logo
  partial.assets.icon = './icon.svg'
  writeManifest({ ...originalManifest, directory: './materialized' })
  writeDesign(partial)
  const fallback = buildSpecimen(manifest, 'workspace')
  assert.equal(fallback.bindings.components.button, neutral.bindings.components.button)
  assert.equal(fallback.bindings.templates.panel, 'framed-panel')
  assert.deepEqual(fallback.identity.assets, {})
  assert.ok(fallback.gaps.includes('assets.logo'))
  assert.ok(fallback.gaps.includes('assets.icon'))
  assert.ok(fallback.gaps.includes('components.button'))
  assert.ok(fallback.html.includes(visualIdentityCss(fallback.identity)))
  assert.match(fallback.html, /<button class="neutral-button" type="reset">Clear note<\/button>/)
  assert.match(fallback.html, /background: var\(--primary\); color: var\(--primary-foreground\)/)

  const output = join(temp, 'published.html')
  writeFileSync(output, 'unchanged')
  const rejectBeforeWrite = (pattern: RegExp) => {
    assert.throws(() => {
      const built = buildSpecimen(manifest, 'workspace')
      writeFileSync(output, built.html)
    }, pattern)
    assert.equal(readFileSync(output, 'utf8'), 'unchanged')
  }
  rmSync(designPath)
  rejectBeforeWrite(/missing source|design\.json/i)
  writeDesign(design)
  writeManifest({ ...originalManifest, schemaVersion: 999 })
  rejectBeforeWrite(/schemaVersion/)
  writeManifest({ ...originalManifest, sourceVersion: '999.0.0' })
  rejectBeforeWrite(/source version/i)
  writeManifest(originalManifest)
  const invalidOtherContext = structuredClone(design)
  invalidOtherContext.entries.find(
    (entry: { context: string }) => entry.context === 'handout',
  ).modes.dark.foreground = '#301b12'
  writeDesign(invalidOtherContext)
  rejectBeforeWrite(/contrast/i)
  writeDesign(design)
  cpSync(join(here, 'fixture/materialized/icon.svg'), join(fixture, 'materialized/icon.svg'))
  console.log('C2: neutral projection, optional fallback diagnostics and read-only rejection')

  const cli = resolve(here, 'build-specimen.ts')
  const run = (args: string[]) => {
    const child = spawnSync(process.execPath, [cli, ...args], { cwd: temp, encoding: 'utf8' })
    assert.equal(child.status, 0, child.stderr)
    return child.stdout
  }
  const installed = buildSpecimen(manifest, 'workspace')
  const relocatedHtml = run(['workspace', manifest])
  assert.equal(relocatedHtml, installed.html)
  assert.ok(relocatedHtml.includes(visualIdentityCss(installed.identity)))
  rmSync(fixture, { recursive: true })
  const neutralHtml = run(['workspace'])
  assert.equal(neutralHtml, neutral.html)
  assert.ok(neutralHtml.includes(visualIdentityCss(neutral.identity)))
  assert.notEqual(relocatedHtml, neutralHtml)
  const nativeBody = (html: string) =>
    html
      .slice(html.indexOf('<body>'))
      .replaceAll('framed-panel', 'neutral-panel')
      .replaceAll('outline-button', 'neutral-button')
  assert.equal(nativeBody(relocatedHtml), nativeBody(neutralHtml))
  assert.match(
    neutralHtml,
    /<input class="neutral-input" id="specimen-note" name="note" placeholder="Write a note">/,
  )
  assert.match(neutralHtml, /<button class="neutral-button" type="reset">Clear note<\/button>/)
  assert.match(
    neutralHtml,
    /<details class="neutral-summary"><summary>About this specimen<\/summary>/,
  )
  console.log('C3: relocated fixture in fresh process and manifest-free neutral presentation')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
