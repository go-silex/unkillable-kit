// Product identity: the commit hook refuses or accepts supplied files before any Product write.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { identityDirectory } from './lib/create-product-destinations'
import { identityClone, identityInputs } from './lib/create-product-identity-clone'
import { suppliedDesign } from './lib/create-product-identity-fixture'
import { readUtf8 } from './lib/create-product-process'
import { lifecycleFixtures } from './lib/lifecycle-self-test'

const root = resolve(import.meta.dir, '../..')

await lifecycleFixtures(
  import.meta.path,
  root,
  'test-create-product-identity-commit',
  (tmp, suite, fixtureEnv) => {
    const { document, adapter, kit, supply, adaptedBy } = identityInputs(tmp)
    const { tree, git, generate, copies, refuse } = identityClone(
      import.meta.path,
      tmp,
      suite,
      fixtureEnv,
    )

    // Inert value in the format of the Kit's own API keys, never written out in this source.
    const keyShaped = `example = sk_${'0'.repeat(48)}\n`
    const keyed = kit('key-shaped', (path) => writeFileSync(join(path, 'notes.md'), keyShaped))
    const keyedDesign = supply('key-shaped.md', `${suppliedDesign}\n${keyShaped}`)
    for (const [label, options] of Object.entries({
      Skin: keyed,
      'DESIGN.md': ['--web-shell', '--design', keyedDesign],
      adapter: adaptedBy('key-shaped.ts', `${readUtf8(adapter)}// ${keyShaped}`),
    }))
      refuse(`${label} the commit hook rejects`, 'trufflehog: secret(s) found', options)

    const nested = (name: string, parent: string) =>
      kit(name, (directory) => {
        mkdirSync(join(directory, parent, 'deep'), { recursive: true })
        writeFileSync(join(directory, parent, 'deep/notes.json'), '{"unformatted":   true}')
      })
    const leftOut = (parent: string) =>
      `out of the commit: ${identityDirectory}/skin.json.skin-1/copy/${parent}/deep/notes.json;`
    refuse('Skin file .gitignore excludes', leftOut('reports'), nested('ignored', 'reports'))
    mkdirSync(join(tree, '.git/info'), { recursive: true })
    const generated = 'apps/sample-web/src/identity/visual-identity.generated'
    for (const [pattern, path, options] of [
      ['DESIGN.md', `${identityDirectory}/DESIGN.md`, []],
      ['*.generated.css', `${generated}.css`, ['--web']],
      ['*.generated.ts', `${generated}.ts`, ['--web-shell']],
      ['skin-adapter.ts', `${identityDirectory}/skin-adapter.ts`, nested('fixed', 'guidance')],
    ] as const) {
      writeFileSync(join(tree, '.git/info/exclude'), `${pattern}\n`)
      refuse(`this clone excludes ${pattern}`, `out of the commit: ${path};`, [...options])
    }
    writeFileSync(join(tree, '.git/info/exclude'), 'private/\n')
    refuse('Skin file only this clone excludes', leftOut('private'), nested('local', 'private'))

    suite.test('accepted input reaches the remote rewrite and leaves no copy behind', () => {
      const head = git(tree, 'rev-parse', 'HEAD')
      const supplies = ['--design', document, ...nested('accepted', 'guidance')]
      const result = generate(['--web-shell', ...supplies])
      assert.ok(result.stdout.includes('fixture-gh-boundary'), result.stdout)
      assert.equal(git(tree, 'rev-parse', 'HEAD'), head)
      assert.ok(!existsSync(join(tree, identityDirectory)))
      assert.deepEqual(copies(), [])
      rmSync(tree, { recursive: true })
    })
  },
)

if (process.argv[2] !== '--fixture-worker' && !process.exitCode)
  console.log('create-product identity commit checks passed')
