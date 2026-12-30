import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OMISSION_FILE } from './kit-apps'
import { kitOnly, productManifest } from './kit-only'
import { type CommandResult, passed, refused } from './kit-upgrade-test-fixture'
import { chomp, type SelfTestSuite } from './self-test'

const omittedFile = 'scripts/kit/select-tooling.ts'
const omittedWorkflow = '.github/workflows/e2e.yml'
const retainedFile = 'scripts/kit/kept-helper.ts'
const retainedWorkflow = '.github/workflows/ci.yml'
const productWorkflow = '.github/workflows/product-custom.yml'
const productFile = 'config/product/deploy-gate.json'
const omittedScripts = ['test:e2e-ci-runner', 'validate:tooling']
const inherit = 'config/product/inheritance.json'

type Mode = 'mixed' | 'all' | 'none'

export type KitOnlyHarness = {
  zonesFile: string
  advance: () => void
  copyFixture: (path: string, dest?: string) => void
  declareOmissions: (apps?: string[]) => void
  fixture: (name: string, hoist?: boolean, plant?: () => void) => void
  head: () => string
  mergeHead: () => boolean
  parents: () => number
  paths: () => { seed: string; product: string }
  pg: (...args: string[]) => string
  sg: (...args: string[]) => string
  status: () => string
  upgrade: (args?: string[], extra?: NodeJS.ProcessEnv) => CommandResult
  write: (base: string, path: string, bytes: string) => void
  writeZones: (apps: string[], omittable?: string[]) => void
}

export function registerKitOnlyUpgradeTests(suite: SelfTestSuite, h: KitOnlyHarness) {
  const manifest = (n: string) =>
    `${JSON.stringify(
      {
        name: 'upgrade-fixture',
        packageManager: 'bun@1.0',
        scripts: {
          lint: `echo retained-${n}`,
          'test:e2e-ci-runner': `echo e2e-${n}`,
          'validate:tooling': `echo tooling-${n}`,
        },
      },
      null,
      2,
    )}\n`

  function open(name: string, mode: Mode = 'none', trackFile = true) {
    h.fixture(name, false, () => {
      const { seed } = h.paths()
      h.writeZones(['demo', 'carried'], mode === 'all' ? ['demo', 'carried'] : ['demo'])
      for (const path of [
        'scripts/kit/check-zero-edit-zones.ts',
        'scripts/kit/lib/physical-path.ts',
        'scripts/kit/lib/product-dependabot.ts',
      ])
        h.copyFixture(path)
      h.write(seed, '.gitignore', 'dist/\nnode_modules/\n')
      h.write(seed, 'outside.txt', 'common\n')
      h.write(seed, 'apps/demo/move.txt', 'demo\n')
      h.write(seed, 'apps/demo/package.json', '{"name":"@kit/demo"}\n')
      h.write(seed, 'apps/carried/move.txt', 'carried-1\n')
      h.write(seed, 'apps/carried/package.json', '{"name":"@kit/carried"}\n')
      h.write(seed, omittedWorkflow, 'name: e2e-1\n')
      h.write(seed, retainedFile, 'retained-1\n')
      h.write(seed, retainedWorkflow, 'name: ci-1\n')
      if (trackFile) h.write(seed, omittedFile, 'omitted-1\n')
      h.write(seed, 'package.json', manifest('1'))
    })
  }

  function declare(mode: Mode) {
    if (mode === 'mixed') h.declareOmissions(['demo'])
    if (mode === 'all') h.declareOmissions(['demo', 'carried'])
  }

  function ownProduct() {
    const { product } = h.paths()
    h.write(product, productWorkflow, 'name: product-custom\n')
    h.write(product, productFile, '{}\n')
    h.pg('add', productWorkflow, productFile)
    h.pg('commit', '-qm', 'product-owned')
  }

  function bump(n: string) {
    const { seed } = h.paths()
    h.write(seed, omittedFile, `omitted-${n}\n`)
    h.write(seed, omittedWorkflow, `name: e2e-${n}\n`)
    h.write(seed, retainedFile, `retained-${n}\n`)
    h.write(seed, retainedWorkflow, `name: ci-${n}\n`)
    h.write(seed, 'apps/carried/move.txt', `carried-${n}\n`)
    h.write(seed, 'package.json', manifest(n))
  }

  // Policy is planted on the Kit tip only. The Product zones stay historical until the merge.
  function publish(extra?: () => void) {
    const { seed } = h.paths()
    const zones = JSON.parse(readFileSync(join(seed, h.zonesFile), 'utf8'))
    zones.kit_only = { files: [omittedFile, omittedWorkflow], scripts: omittedScripts }
    h.write(seed, h.zonesFile, `${JSON.stringify(zones)}\n`)
    extra?.()
    h.advance()
  }

  function tipPolicy() {
    const policy = kitOnly(h.sg('show', `HEAD:${h.zonesFile}`))
    if (!policy) throw new Error('tip has no kit_only policy')
    return policy
  }

  function assertProjected(n: string, mode: Mode) {
    const { product } = h.paths()
    const policy = tipPolicy()
    assert.equal(h.parents(), 3)
    assert.equal(h.pg('rev-parse', 'HEAD^2'), h.sg('rev-parse', 'HEAD'))
    assert.equal(h.status(), '')
    assert.equal(
      h.pg('show', 'HEAD:package.json'),
      chomp(productManifest(`${h.sg('show', 'HEAD:package.json')}\n`, policy)),
    )
    const scripts = JSON.parse(h.pg('show', 'HEAD:package.json')).scripts
    assert.equal(scripts.lint, `echo retained-${n}`)
    assert.equal(scripts['test:e2e-ci-runner'], undefined)
    assert.equal(scripts['validate:tooling'], undefined)
    assert.equal(
      JSON.parse(h.sg('show', 'HEAD:package.json')).scripts['test:e2e-ci-runner'],
      `echo e2e-${n}`,
    )
    for (const path of [omittedFile, omittedWorkflow]) {
      assert.equal(h.pg('ls-tree', '-r', 'HEAD', '--', path), '')
      assert.equal(existsSync(join(product, path)), false)
      assert.equal(h.pg('show', `HEAD^2:${path}`), h.sg('show', `HEAD:${path}`))
    }
    assert.equal(h.pg('show', `HEAD:${retainedFile}`), `retained-${n}`)
    assert.equal(h.pg('show', `HEAD:${retainedWorkflow}`), `name: ci-${n}`)
    assert.equal(h.pg('show', `HEAD:${productWorkflow}`), 'name: product-custom')
    assert.equal(h.pg('show', `HEAD:${productFile}`), '{}')
    assert.equal(
      JSON.parse(h.pg('show', `HEAD:${inherit}`)).upstreamCommit,
      h.sg('rev-parse', 'HEAD'),
    )
    if (mode === 'all') {
      assert.equal(h.pg('ls-tree', '-r', 'HEAD', '--', 'apps/demo', 'apps/carried'), '')
    } else {
      assert.equal(h.pg('show', 'HEAD:apps/carried/move.txt'), `carried-${n}`)
      if (mode === 'mixed') assert.equal(h.pg('ls-tree', '-r', 'HEAD', '--', 'apps/demo'), '')
      else assert.equal(h.pg('show', 'HEAD:apps/demo/move.txt'), 'demo')
    }
    if (mode === 'none') assert.equal(h.pg('ls-tree', '-r', 'HEAD', '--', OMISSION_FILE), '')
  }

  function upgraded() {
    assert.match(
      passed(h.upgrade([], { REAL_ZERO_EDIT: '1' })),
      /check-zero-edit-zones: (?:OK|PASS)/,
    )
  }

  suite.test('verified App mode continues adoption only at the reviewed Kit commit', () => {
    open('kit-only-app-pin')
    ownProduct()
    const pin = (v: string) =>
      h.write(h.paths().seed, retainedWorkflow, `uses: actions/create-github-app-token@${v}\n`)
    publish(() => pin('v4'))
    const reviewed = h.sg('rev-parse', 'HEAD')
    stayed(retainedWorkflow, 'name: ci-1\n', /new actions\/create-github-app-token pin/)
    pin('v5')
    h.advance()
    h.pg('fetch', 'upstream')
    passed(h.upgrade(['--app-mode-verified-for', reviewed], { REAL_ZERO_EDIT: '1' }))
    assert.equal(h.pg('rev-parse', 'HEAD^2'), reviewed)
    assert.equal(h.pg('ls-tree', 'HEAD', '--', omittedFile, omittedWorkflow), '')
    const { scripts } = JSON.parse(h.pg('show', 'HEAD:package.json'))
    assert.equal(scripts['validate:tooling'], undefined)
    stayed(retainedWorkflow, 'uses: actions/create-github-app-token@v4\n', /token@v5/)
  })

  function stayed(path: string, bytes: string, notice: RegExp) {
    const before = h.head()
    refused(h.upgrade(), notice)
    assert.equal(h.head(), before)
    assert.equal(h.mergeHead(), false)
    assert.equal(h.status(), '')
    assert.equal(readFileSync(join(h.paths().product, path), 'utf8'), bytes)
  }

  for (const mode of ['mixed', 'all'] as const) {
    suite.test(`kit-only upgrade omits files and commands with ${mode} Kit App omissions`, () => {
      open(`kit-only-${mode}`, mode)
      declare(mode)
      ownProduct()
      assert.equal(kitOnly(h.pg('show', `HEAD:${h.zonesFile}`)), undefined)
      publish(() => bump('2'))
      upgraded()
      assertProjected('2', mode)
    })
  }

  suite.test(
    'second upgrade without an omission declaration does not restore Kit-only files or commands',
    () => {
      open('kit-only-second')
      ownProduct()
      assert.equal(kitOnly(h.pg('show', `HEAD:${h.zonesFile}`)), undefined)
      publish(() => bump('2'))
      upgraded()
      assertProjected('2', 'none')
      bump('3')
      h.advance()
      upgraded()
      assertProjected('3', 'none')
    },
  )

  suite.test('checked-in Product edit of a Kit-only path stops before the merge', () => {
    open('kit-only-checked-in')
    const bytes = 'product edit\n'
    h.write(h.paths().product, omittedFile, bytes)
    h.pg('add', omittedFile)
    h.pg('commit', '-qm', 'product edit')
    publish()
    stayed(
      omittedFile,
      bytes,
      /Kit-only path has checked-in Product edits: scripts\/kit\/select-tooling\.ts/,
    )
  })

  suite.test('an edited Product manifest cannot be replaced by the Kit projection', () => {
    open('kit-only-custom-script')
    const bytes = manifest('1').replace('echo retained-1', 'echo product')
    h.write(h.paths().product, 'package.json', bytes)
    h.pg('commit', '-qam', 'customize retained script')
    publish(() => bump('2'))
    stayed('package.json', bytes, /checked-in Product edits: package.json/)
  })

  suite.test('an incomplete Kit tip cannot turn a missing file into a valid omission', () => {
    open('kit-only-incomplete')
    publish(() => h.sg('rm', '-q', '--', omittedFile))
    stayed(omittedFile, 'omitted-1\n', /missing Kit-only file at incoming tip/)
  })

  suite.test('assume-unchanged local edit of a Kit-only path stops before the merge', () => {
    open('kit-only-local')
    const bytes = 'local edit\n'
    // status stays clean: assume-unchanged hides the edit from the dirty-tree check.
    h.pg('update-index', '--assume-unchanged', '--', omittedFile)
    h.write(h.paths().product, omittedFile, bytes)
    assert.equal(h.status(), '')
    publish()
    stayed(omittedFile, bytes, /dirty Product projection path: scripts\/kit\/select-tooling\.ts/)
  })

  suite.test('ignored Kit-only path collision keeps the local bytes and does not merge', () => {
    open('kit-only-ignored', 'none', false)
    const bytes = 'local ignored bytes\n'
    h.write(h.paths().product, '.gitignore', `dist/\nnode_modules/\n${omittedFile}\n`)
    h.pg('add', '.gitignore')
    h.pg('commit', '-qm', 'ignore Kit-only path')
    h.write(h.paths().product, omittedFile, bytes)
    assert.equal(h.status(), '')
    publish(() => h.write(h.paths().seed, omittedFile, 'upstream bytes\n'))
    stayed(omittedFile, bytes, /ignored|would be overwritten/i)
  })

  suite.test('unrelated conflict stays unresolved after Kit-only paths are pruned', () => {
    open('kit-only-conflict')
    h.write(h.paths().product, 'outside.txt', 'Product edit\n')
    h.pg('commit', '-qam', 'Product outside edit')
    const before = h.head()
    publish(() => {
      bump('2')
      h.write(h.paths().seed, 'outside.txt', 'Kit edit\n')
    })
    refused(h.upgrade(), /resolve the merge conflict/)
    assert.equal(h.mergeHead(), true)
    assert.equal(h.head(), before)
    assert.equal(h.pg('diff', '--name-only', '--diff-filter=U'), 'outside.txt')
    assert.equal(h.pg('show', ':2:outside.txt'), 'Product edit')
    assert.equal(h.pg('show', ':3:outside.txt'), 'Kit edit')
    assert.equal(h.pg('ls-files', '--', omittedFile, omittedWorkflow), '')
    assert.equal(existsSync(join(h.paths().product, omittedFile)), false)
    assert.equal(existsSync(join(h.paths().product, omittedWorkflow)), false)
    assert.equal(
      h.pg('show', ':package.json'),
      chomp(productManifest(`${h.sg('show', 'HEAD:package.json')}\n`, tipPolicy())),
    )
  })
}
