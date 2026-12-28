// Product identity: projection and input refusals. The commit suite exercises Git exclusions and hooks.
import assert from 'node:assert/strict'
import { cpSync, existsSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { VisualIdentityLayer } from '../../packages/ui/src/visual-identity'
import { resolveVisualIdentity } from '../../packages/ui/src/visual-identity'
import { type IdentityOptions, parseArgs } from './lib/create-product-args'
import { identityDirectory } from './lib/create-product-destinations'
import { writeIdentitySources } from './lib/create-product-identity'
import { identityClone, identityInputs } from './lib/create-product-identity-clone'
import { suppliedAdapter, suppliedDesign } from './lib/create-product-identity-fixture'
import { readUtf8 } from './lib/create-product-process'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import { run } from './lib/self-test'
import { projectProductIdentity } from './product-identity'
import { specimenCatalog } from './skin/build-specimen'
import { applySkinChange, planSkinChange } from './skin/skin-sync'
import { readSkinTree } from './skin/skin-tree'
import { syntheticAdapter } from './skin/synthetic-adapter'

const root = resolve(import.meta.dir, '../..')
function layerOf(source: string | Uint8Array | undefined): VisualIdentityLayer {
  const text = String(source)
  // The generated module is formatted TypeScript, not JSON: evaluate its only value.
  return new Function(`return ${text.slice(text.indexOf(' = ') + 3)}`)()
}

await lifecycleFixtures(
  import.meta.path,
  root,
  'test-create-product-identity',
  (tmp, suite, fixtureEnv) => {
    const { supplied, document, adapter, skinSource, kit, supply, adaptedBy } = identityInputs(tmp)
    function sources(label: string, options: IdentityOptions = {}, name = 'sample') {
      const tree = join(tmp, label)
      writeIdentitySources(tree, { name, webStarter: 'web-shell' }, options)
      return { tree, directory: join(tree, identityDirectory) }
    }
    function adoptSkin(directory: string, source: string) {
      const change = {
        manifestPath: join(directory, 'skin.json'),
        target: { source },
        adapter: syntheticAdapter,
        catalog: specimenCatalog,
      }
      applySkinChange({ ...change, plan: planSkinChange(change).id })
    }
    function command(tree: string) {
      // The generated command imports the Kit by its path in the Product.
      symlinkSync(join(root, 'scripts'), join(tree, 'scripts'))
      return (...flags: string[]) =>
        run(process.execPath, ['--no-env-file', `${identityDirectory}/build.ts`, ...flags], {
          cwd: tree,
          env: fixtureEnv,
          mergeOutput: true,
        })
    }
    const file = 'apps/sample-web/src/identity/visual-identity.generated.ts'
    const css = 'apps/sample-web/src/identity/visual-identity.generated.css'

    suite.test('neutral sources keep Kit values inherited, even for a YAML keyword name', () => {
      const { directory } = sources('neutral', {}, 'true')
      const { files } = projectProductIdentity({ directory, outputs: [{ file }] })
      assert.deepEqual(layerOf(files.get(file)), { displayName: 'true' })
    })

    suite.test('an API-only identity reaches a surface added later', () => {
      const { directory } = sources('later', { design: document })
      assert.equal(projectProductIdentity({ directory, outputs: [] }).files.size, 0)
      const { files } = projectProductIdentity({ directory, outputs: [{ file }, { file: css }] })
      const layer = layerOf(files.get(file))
      assert.equal(layer.displayName, 'Northstar')
      const identity = resolveVisualIdentity({ overrides: layer })
      assert.equal(identity.modes.dark.colors.primary, '#0b3d5c')
      assert.equal(identity.provenance['modes.light.colors.background'], 'neutral')
      assert.ok(String(files.get(css)).includes('--primary: #0b3d5c;'))
    })

    suite.test('a Skin keeps its contexts and hands over only its own assets', () => {
      const { directory } = sources('skin', { design: document })
      adoptSkin(directory, skinSource)
      const skin = { adapter: syntheticAdapter, catalog: specimenCatalog }
      const project = (assets?: string) =>
        projectProductIdentity({ directory, skin, outputs: [{ file, assets }] }).files
      const files = project('apps/sample-web/public')
      const layer = layerOf(files.get(file))
      assert.deepEqual(layer.assets, {
        logo: 'visual-identity/logo.svg',
        icon: 'visual-identity/icon.svg',
      })
      assert.ok(files.has('apps/sample-web/public/visual-identity/logo.svg'))
      assert.ok(Object.keys(layer.contexts ?? {}).includes('handout'))
      // The Document wins over the Skin in every context.
      const handout = resolveVisualIdentity({ overrides: layer, context: 'handout' })
      assert.equal(handout.modes.light.colors.primary, '#0b3d5c')
      assert.notDeepEqual(handout.modes, resolveVisualIdentity({ overrides: layer }).modes)
      const bare = project()
      assert.equal(bare.size, 1)
      assert.equal(layerOf(bare.get(file)).assets, undefined)
    })

    suite.test('the Product command writes, detects drift and keeps output on a bad edit', () => {
      const { tree, directory } = sources('command', { design: document })
      const build = command(tree)
      const output = join(tree, file)
      assert.equal(build('--check').code, 1)
      assert.ok(!existsSync(output), '--check wrote a file')
      assert.equal(build().code, 0)
      assert.equal(build('--check').code, 0)
      const valid = readUtf8(output)
      const source = join(directory, 'DESIGN.md')
      writeFileSync(source, suppliedDesign.replace('#0b3d5c', '#0b3d5d'))
      const drift = build('--check')
      assert.equal(drift.code, 1)
      assert.ok(drift.stdout.includes(`${file} out of date`), drift.stdout)
      writeFileSync(source, suppliedDesign.replace('#0b3d5c', '#fefefe'))
      const refused = build()
      assert.equal(refused.code, 1)
      assert.ok(refused.stdout.includes('below 4.5:1 contrast'), refused.stdout)
      assert.equal(readUtf8(output), valid)
    })

    suite.test('a Skin update names the asset it no longer generates, without deleting it', () => {
      const { tree, directory } = sources('renamed', { skin: { source: skinSource, adapter } })
      const build = command(tree)
      adoptSkin(directory, skinSource)
      const assets = 'apps/sample-web/public/visual-identity'
      const first = build()
      assert.equal(first.code, 0, first.stdout)
      const update = join(supplied, 'renamed-logo')
      cpSync(skinSource, update, { recursive: true })
      renameSync(join(update, 'logo.svg'), join(update, 'mark.svg'))
      const design = join(update, 'design.json')
      writeFileSync(design, readUtf8(design).replace('"logo.svg"', '"mark.svg"'))
      adoptSkin(directory, update)
      for (const result of [build(), build('--check')]) {
        assert.equal(result.code, 1, result.stdout)
        assert.ok(result.stdout.includes(`${assets}/logo.svg no longer generated`), result.stdout)
      }
      assert.ok(existsSync(join(tree, assets, 'mark.svg')))
      rmSync(join(tree, assets, 'logo.svg'))
      const settled = build('--check')
      assert.equal(settled.code, 0, settled.stdout)

      // A retired destination is no longer in `outputs`, but its files are still public.
      const source = join(directory, 'build.ts')
      const configured = readUtf8(source)
      const output = `{ file: '${file}', assets: 'apps/sample-web/public' }`
      assert.ok(configured.includes(output))
      const unexpected = `${assets}/icon.svg, ${assets}/mark.svg no longer generated`
      for (const replacement of [`{ file: '${file}' }`, '']) {
        writeFileSync(source, configured.replace(output, replacement))
        for (const result of [build(), build('--check')]) {
          assert.equal(result.code, 1, result.stdout)
          assert.ok(result.stdout.includes(unexpected), result.stdout)
        }
      }
      rmSync(join(tree, assets), { recursive: true })
      const retired = build('--check')
      assert.equal(retired.code, 0, retired.stdout)
      writeFileSync(source, configured.replace('sample-web/public', 'sample-web/static'))
      const misplaced = build()
      assert.equal(misplaced.code, 1)
      assert.ok(misplaced.stdout.includes('assets must be apps/<app>/public'), misplaced.stdout)
      assert.ok(!existsSync(join(tree, 'apps/sample-web/static')))
    })

    suite.test('Git keeps the exact bytes of a Skin, whatever its line-ending settings', () => {
      const { tree, directory } = sources('bytes')
      const crlf = join(supplied, 'crlf')
      cpSync(skinSource, crlf, { recursive: true })
      const logo = join(crlf, 'logo.svg')
      writeFileSync(logo, readUtf8(logo).replace(/\r?\n/g, '\r\n'))
      adoptSkin(directory, crlf)
      const assets = 'apps/sample-web/public/visual-identity'
      cpSync(crlf, join(tree, assets), { recursive: true })
      cpSync(join(root, '.gitattributes'), join(tree, '.gitattributes'))
      const inGit = (cwd: string, ...args: string[]) => {
        const result = run('git', args, { cwd, env: fixtureEnv })
        assert.equal(result.code, 0, result.stderr)
      }
      inGit(tree, 'init', '-q')
      inGit(tree, '-c', 'core.autocrlf=input', 'add', '.')
      const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com']
      inGit(tree, ...identity, 'commit', '-qm', 'fixture')
      for (const setting of ['false', 'true']) {
        const checkout = join(tmp, `bytes-${setting}`)
        inGit(tmp, '-c', `core.autocrlf=${setting}`, 'clone', '-q', tree, checkout)
        for (const path of [`${identityDirectory}/skin.json.skin-1`, assets])
          assert.deepEqual(
            readSkinTree(join(checkout, path)).files,
            readSkinTree(join(tree, path)).files,
          )
      }
    })

    suite.test('option pairs and duplicates are refused', () => {
      assert.throws(() => parseArgs(['sample', '--skin', 'kit']), /must be used together/)
      assert.throws(() => parseArgs(['sample', '--skin-adapter', 'a.ts']), /must be used together/)
      assert.throws(() => parseArgs(['--design', 'a', '--design', 'b']), /duplicate --design/)
      assert.throws(() => parseArgs(['--design']), /missing --design value/)
    })

    const { refuse } = identityClone(import.meta.path, tmp, suite, fixtureEnv)
    refuse('missing DESIGN.md', '--design is not a file', ['--design', join(supplied, 'none')])
    const noSkin = ['--skin', join(supplied, 'none'), '--skin-adapter', adapter]
    refuse('missing Skin', '--skin is not a directory', noSkin)
    const malformed = supply('malformed.md', '---\nname: [\n---\n')
    refuse('malformed DESIGN.md', 'invalid YAML', ['--design', malformed])
    const unreadable = supply('contrast.md', suppliedDesign.replace('#0b3d5c', '#fefefe'))
    refuse('unreadable color pair', 'below 4.5:1 contrast', ['--design', unreadable])
    const noAdapter = adaptedBy('empty.ts', 'export const other = 1\n')
    refuse('module without an adapter', 'must export an `adapter` function', noAdapter)
    const noCatalog = adaptedBy('no-catalog.ts', suppliedAdapter)
    refuse('bindings without a catalog', 'unknown components.button slot', noCatalog)
    const mistyped = `${readUtf8(adapter)}\nexport const wrong: string = 1\n`
    refuse('adapter type error', 'typecheck:tooling fails', adaptedBy('typed.ts', mistyped))
    refuse(
      'link in the Skin',
      'must be a local directory or regular file',
      kit('linked', (directory) => symlinkSync(document, join(directory, 'link.md'))),
    )
    refuse(
      'source code in the Skin',
      'tsconfig-orphans:check fails',
      kit('code', (directory) =>
        writeFileSync(join(directory, 'button.ts'), 'export const a = 1\n'),
      ),
    )
  },
)

if (process.argv[2] !== '--fixture-worker' && !process.exitCode)
  console.log('create-product identity input checks passed')
