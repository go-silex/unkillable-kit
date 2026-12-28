// CP-COVERAGE-ORDER: characterize listing and execution in isolated Kit and Product fixtures.
import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite } from './lib/self-test'

const ROOT = resolve(import.meta.dirname, '../..')
const RUNNER = 'scripts/kit/test-coverage.ts'
const SELF = 'scripts/kit/test-coverage-order.ts'
const FLAGS = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', 'run']
const TMP = mkdtempSync(join(tmpdir(), 'kit-coverage-order-'))
// A pre-push hook can export Git paths; a fixture commit must never move its branch.
const env = hermeticGitEnv()
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Coverage',
  GIT_AUTHOR_EMAIL: 'coverage@example.invalid',
  GIT_COMMITTER_NAME: 'Coverage',
  GIT_COMMITTER_EMAIL: 'coverage@example.invalid',
}
const suite = createSuite('coverage-order self-test')
const { test } = suite
let nextTree = 0

function put(tree: string, file: string, content: string): void {
  const dest = join(tree, file)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, `${content}\n`)
}

function copy(tree: string, file: string): void {
  const dest = join(tree, file)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(join(ROOT, file), dest)
}

function bun(tree: string, script: string, overrides: NodeJS.ProcessEnv, args: string[] = []) {
  return spawnSync(process.execPath, [...FLAGS, script, ...args], {
    cwd: tree,
    env: { ...env, ...overrides },
    encoding: 'utf8',
  })
}

function output(result: SpawnSyncReturns<string>): string {
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.replace(/\n+$/, '')
}

function git(tree: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', tree, ...args], {
    encoding: 'utf8',
    env: { ...env, ...IDENTITY },
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function commit(tree: string, message: string): void {
  git(tree, 'add', '--all')
  git(tree, 'commit', '-q', '-m', message)
}

function check(
  tree: string,
  name: string,
  code: number,
  expected?: string,
  marker?: string,
  overrides: NodeJS.ProcessEnv = { COVERAGE_LIST_ONLY: '1' },
): void {
  test(`${name} (exit ${code})`, () => {
    const result = bun(tree, RUNNER, overrides)
    assert.equal(result.status, code, `${result.stdout}\n${result.stderr}`)
    if (expected !== undefined) assert.equal(result.stdout, expected ? `${expected}\n` : '')
    if (marker !== undefined) assert.ok(result.stderr.includes(marker), result.stderr)
    assert.equal(existsSync(join(tree, 'coverage')), false, 'listing must not touch coverage/')
  })
}
function run(): void {
  const kitOrder = output(bun(ROOT, RUNNER, { COVERAGE_LIST_KIT: '1' }))
  assert.ok(kitOrder, 'kit seam printed nothing')
  const kit = kitOrder.split('\n')
  function makeTree(...extra: string[]): string {
    const tree = join(TMP, `t${++nextTree}`)
    copy(tree, RUNNER)
    copy(tree, 'scripts/kit/root-gate-enrollment.ts')
    copy(tree, 'scripts/kit/root-gate-coverage-weights.ts')
    copy(tree, 'scripts/kit/root-gate-coverage-command.ts')
    copy(tree, 'scripts/kit/lib/kit-apps.ts')
    copy(tree, 'scripts/kit/lib/checkout-ls-files.ts')
    copy(tree, 'scripts/kit/lib/checkout-integrity.ts')
    copy(tree, 'scripts/kit/lib/jsonc-strict.ts')
    copy(tree, 'scripts/kit/resolve-tree-identity.ts')
    copy(tree, 'config/kit/zero-edit-zones.json')
    copy(tree, 'config/kit/bunfig.gates.toml')
    put(
      tree,
      'package.json',
      '{ "name": "fixture", "private": true, "workspaces": ["apps/*", "packages/*"] }',
    )
    for (const workspace of [...kit, ...extra]) {
      put(
        tree,
        `${workspace}/package.json`,
        '{ "name": "ws", "scripts": { "test:coverage": "vitest run --coverage" } }',
      )
    }
    return tree
  }
  const orderFile = 'config/product/coverage-order.txt'
  const partitionsFile = 'config/product/coverage-partitions.txt'
  const changed = (base: string) => ({ COVERAGE_LIST_ONLY: '1', COVERAGE_CHANGED_BASE: base })
  const only = (workspace: string) => ({ COVERAGE_LIST_ONLY: '1', COVERAGE_ONLY: workspace })
  console.log('== kit-only (no extension file) ==')
  check(makeTree(), 'bare kit: order is the kit tiers', 0, kitOrder)

  console.log('== product tiers ==')
  let tree = makeTree('apps/acme-api', 'apps/acme-mcp', 'apps/acme-web')
  put(
    tree,
    orderFile,
    '# product risk tiers\nhigh apps/acme-api   # trailing comment\nhigh apps/acme-mcp\n\nlower apps/acme-web',
  )
  const inserted = kit.flatMap((workspace) => {
    if (workspace === 'apps/example-api') return [workspace, 'apps/acme-api', 'apps/acme-mcp']
    if (workspace === 'apps/mcp-example') return [workspace, 'apps/acme-web']
    return [workspace]
  })
  check(tree, 'listed workspaces land at the end of their tier', 0, inserted.join('\n'))

  console.log('== Product files name Product Apps only (ADR-0024 D2) ==')
  tree = makeTree('packages/feedback')
  assert.equal(existsSync(join(tree, 'config/product/inheritance.json')), false)
  put(tree, orderFile, 'medium packages/feedback')
  check(
    tree,
    'a package takes no tier from the Product file, even in a kit-mode clone',
    1,
    undefined,
    `${orderFile}:1: packages/feedback is not a Product App`,
  )

  console.log('== reconcile failures ==')
  tree = makeTree('apps/acme-api')
  check(
    tree,
    'discovered but unlisted workspace fails and names the file',
    1,
    undefined,
    'unknown workspace: apps/acme-api',
  )
  check(tree, '…with the actionable hint', 1, undefined, 'config/product/coverage-order.txt')
  tree = makeTree()
  put(tree, orderFile, 'high apps/gone')
  check(
    tree,
    'listed workspace that no longer declares test:coverage is stale',
    1,
    undefined,
    'stale entry: apps/gone',
  )
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'high apps/acme-api\nlower apps/acme-api')
  check(
    tree,
    'same workspace twice in the extension file',
    1,
    undefined,
    'duplicate entry: apps/acme-api',
  )
  tree = makeTree()
  put(tree, orderFile, 'high apps/example-api')
  check(
    tree,
    'a Product tier for a Kit App is refused',
    1,
    undefined,
    `${orderFile}:1: apps/example-api is not a Product App`,
  )
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'urgent apps/acme-api')
  check(tree, 'unknown tier', 1, undefined, 'unknown tier "urgent"')
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'apps/acme-api')
  check(tree, 'line without a tier is malformed', 1, undefined, 'malformed line')

  console.log('== coverage partitions ==')
  const partsOnly = { COVERAGE_LIST_PARTS: '1' }
  check(makeTree(), 'bare Kit can list no partitions', 0, '', undefined, partsOnly)
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'high apps/acme-api')
  put(tree, partitionsFile, 'apps/acme-api 3')
  check(tree, 'Product partitions only', 0, 'apps/acme-api 3', undefined, partsOnly)
  put(tree, partitionsFile, 'apps/acme-api 8')
  check(tree, 'Product partitions at the maximum', 0, 'apps/acme-api 8', undefined, partsOnly)
  for (const declaration of [
    'apps/acme-api',
    'apps/acme-api 1',
    'apps/acme-api 9',
    'apps/acme-api 10',
    'packages/auth 2',
    'apps/missing 2',
    'apps/example-api 2',
    'apps/acme-api 2 extra',
    'apps/acme-api 2\napps/acme-api 3',
  ]) {
    put(tree, partitionsFile, declaration)
    check(tree, `invalid partition: ${declaration}`, 1, undefined, 'test-coverage:')
  }
  put(tree, partitionsFile, 'apps/example-web 2')
  check(
    tree,
    'a Product partition of a Kit App is refused',
    1,
    undefined,
    `${partitionsFile} declares Product Apps only, not apps/example-web`,
  )
  console.log('== single workspace and changed-base ==')
  tree = makeTree('apps/acme-api', 'apps/acme-web')
  put(tree, orderFile, 'high apps/acme-api\nlower apps/acme-web')
  const full = output(bun(tree, RUNNER, { COVERAGE_LIST_ONLY: '1' }))
  const oneApi = only('apps/acme-api')
  check(tree, 'COVERAGE_ONLY keeps one resolved workspace', 0, 'apps/acme-api', undefined, oneApi)
  check(
    tree,
    'COVERAGE_ONLY outside the order is refused',
    1,
    undefined,
    'not in the coverage order',
    only('apps/missing'),
  )
  check(
    tree,
    'COVERAGE_ONLY must be a workspace path',
    1,
    undefined,
    'not a workspace path',
    only('../package.json'),
  )
  check(tree, 'COVERAGE_ONLY and changed-base are exclusive', 1, undefined, 'mutually exclusive', {
    ...oneApi,
    COVERAGE_CHANGED_BASE: 'HEAD',
  })
  git(tree, 'init', '-q')
  commit(tree, 'base')
  let base = git(tree, 'rev-parse', 'HEAD')
  check(tree, 'empty diff keeps the full bar', 0, full, undefined, changed(base))
  put(tree, 'apps/acme-web/src/touched.txt', 'web')
  put(tree, 'apps/acme-api/src/touched.txt', 'api')
  put(tree, 'apps/acme-api/src/again.txt', 'api-again')
  commit(tree, 'apps')
  check(
    tree,
    'changed apps stay in tier order and are not duplicated',
    0,
    'apps/acme-api\napps/acme-web',
    undefined,
    changed(base),
  )
  const pkg = kit.find((workspace) => workspace.startsWith('packages/'))
  assert.ok(pkg)
  put(tree, `${pkg}/src/touched.txt`, 'pkg')
  commit(tree, 'package')
  check(tree, 'a package change keeps the full bar', 0, full, undefined, changed(base))
  put(tree, 'README.md', 'note')
  commit(tree, 'root')
  check(tree, 'a root change keeps the full bar', 0, full, undefined, changed(base))
  git(tree, 'config', 'diff.renames', 'true')
  const web = 'apps/acme-web'
  const api = 'apps/acme-api'
  for (const [from, to, expected] of [
    [`${api}/src/again.txt`, `${web}/src/api.txt`, `${api}\n${web}`],
    [`${web}/src/api.txt`, `${web}/src/again.txt`, web],
    [`${pkg}/src/touched.txt`, `${web}/src/pkg.txt`, full],
  ] as const) {
    git(tree, 'mv', from, to)
    commit(tree, `move ${from} to ${to}`)
    check(tree, `rename ${from} to ${to}`, 0, expected, undefined, changed('HEAD^'))
  }
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'high apps/acme-api')
  git(tree, 'init', '-q')
  commit(tree, 'base')
  base = git(tree, 'rev-parse', 'HEAD')
  put(tree, 'apps/not-covered/src/touched.txt', 'stray')
  commit(tree, 'stray')
  check(
    tree,
    'a changed app outside the bar is refused',
    1,
    undefined,
    'refusing to skip the bar',
    changed(base),
  )
  put(tree, 'apps/acme-api/src/touched.txt', 'known')
  commit(tree, 'mixed')
  check(
    tree,
    'a known app does not hide an app outside the bar',
    1,
    undefined,
    'refusing to skip the bar',
    changed(base),
  )
  check(
    tree,
    'an unreadable base is refused',
    1,
    undefined,
    'cannot read changes',
    changed('not-a-ref'),
  )

  if (process.argv[2] !== '--consumer-fixture') {
    test('live coverage alias keeps the caller Git directory and alternate object store', () => {
      const fixture = makeTree()
      const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>
      }
      const manifestPath = join(fixture, 'package.json')
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      manifest.scripts = { 'test:coverage': scripts['test:coverage'] }
      writeFileSync(manifestPath, JSON.stringify(manifest))
      copy(fixture, 'scripts/kit/lib/hermetic-git-preload.ts')
      copy(fixture, 'scripts/kit/lib/hermetic-git.ts')

      const store = join(fixture, 'object-source')
      mkdirSync(store)
      git(store, 'init', '-q')
      put(store, 'apps/example-api/src/changed.ts', 'export const initial = true')
      commit(store, 'base')
      const liveBase = git(store, 'rev-parse', 'HEAD')
      put(store, 'apps/example-api/src/changed.ts', 'export {}')
      commit(store, 'changed app')

      const gitDir = join(fixture, 'caller.git')
      git(fixture, 'init', '-q', '--bare', gitDir)
      writeFileSync(join(gitDir, 'HEAD'), `${git(store, 'rev-parse', 'HEAD')}\n`)
      const overrides = {
        ...changed(liveBase),
        GIT_DIR: gitDir,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(store, '.git/objects'),
      }
      const list = (extra: NodeJS.ProcessEnv = {}) =>
        spawnSync(process.execPath, ['--no-env-file', 'run', 'test:coverage'], {
          cwd: fixture,
          env: { ...env, ...overrides, ...extra },
          encoding: 'utf8',
        })
      assert.equal(output(list()), 'apps/example-api')
      for (const name of ['GIT_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
        const result = list({ [name]: undefined })
        assert.equal(result.status, 1)
        assert.match(result.stderr, /cannot read changes from /)
      }
      assert.equal(existsSync(join(fixture, 'coverage')), false)
    })
    console.log('== self-test isolation from an existing consumer extension ==')
    test('full suite green from a checkout with a consumer extension, kit list free of product entries', () => {
      const consumer = makeTree('apps/acme-api')
      put(consumer, orderFile, 'medium apps/acme-api')
      copy(consumer, SELF)
      copy(consumer, 'scripts/kit/lib/hermetic-git-preload.ts')
      copy(consumer, 'scripts/kit/lib/hermetic-git.ts')
      copy(consumer, 'scripts/kit/lib/self-test.ts')
      copy(consumer, 'scripts/kit/print-coverage-summary.ts')
      const live = output(bun(consumer, RUNNER, { COVERAGE_LIST_ONLY: '1' }))
      const kitOnly = output(bun(consumer, RUNNER, { COVERAGE_LIST_KIT: '1' }))
      assert.ok(
        live.includes('apps/acme-api') && !kitOnly.includes('apps/acme-api'),
        'consumer fixture must be Product-shaped',
      )
      const nested = bun(consumer, SELF, {}, ['--consumer-fixture'])
      assert.match(output(nested), /, 0 failed/)
    })
  }

  test('all list modes run without Node and never touch Vitest or existing coverage', () => {
    const nodeLess = makeTree('apps/acme-api')
    put(nodeLess, orderFile, 'high apps/acme-api')
    put(nodeLess, partitionsFile, 'apps/acme-api 3')
    put(nodeLess, 'coverage/keep', 'preexisting')
    put(nodeLess, 'bin/bunx', '#!/bin/sh\nprintf called > "$VITEST_PROBE"\nexit 97')
    chmodSync(join(nodeLess, 'bin/bunx'), 0o700)
    const probe = join(nodeLess, 'vitest-called')
    const isolated = { PATH: join(nodeLess, 'bin'), VITEST_PROBE: probe }
    const liveOrder = kit.flatMap((workspace) =>
      workspace === 'apps/example-api' ? [workspace, 'apps/acme-api'] : [workspace],
    )
    const listOnly = bun(nodeLess, RUNNER, { ...isolated, COVERAGE_LIST_ONLY: '1' })
    const listParts = bun(nodeLess, RUNNER, { ...isolated, COVERAGE_LIST_PARTS: '1' })
    // The full Kit list needs neither a root manifest nor the loader's module closure.
    const standalone = join(nodeLess, 'standalone')
    copy(standalone, RUNNER)
    copy(standalone, 'config/kit/bunfig.gates.toml')
    const listKit = bun(standalone, RUNNER, { ...isolated, COVERAGE_LIST_KIT: '1' })
    for (const [result, expected] of [
      [listOnly, `${liveOrder.join('\n')}\n`],
      [listParts, 'apps/acme-api 3\n'],
      [listKit, `${kitOrder}\n`],
    ] as const) {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stderr, '')
      assert.equal(result.stdout, expected)
    }
    assert.equal(existsSync(probe), false)
    assert.equal(readFileSync(join(nodeLess, 'coverage/keep'), 'utf8'), 'preexisting\n')
  })

  test('coverage starts each workspace in the listed execution order', () => {
    const tree = makeTree('apps/acme-api')
    put(tree, orderFile, 'high apps/acme-api')
    const tool = 'bin/bunx'
    put(tree, tool, '#!/bin/sh\nprintf "%s\\n" "$PWD" >> "$TRACE"')
    chmodSync(join(tree, tool), 0o700)
    copy(tree, 'scripts/kit/print-coverage-summary.ts')
    const trace = join(tree, 'trace')
    const listed = output(bun(tree, RUNNER, { COVERAGE_LIST_ONLY: '1' })).split('\n')
    output(
      bun(tree, RUNNER, {
        COVERAGE_PART: '1/2',
        COVERAGE_BLOB: join(tree, 'result.json'),
        PATH: `${join(tree, 'bin')}:${env.PATH ?? ''}`,
        TRACE: trace,
      }),
    )
    assert.equal(
      readFileSync(trace, 'utf8'),
      `${listed.map((workspace) => join(tree, workspace)).join('\n')}\n`,
    )
  })

  const links = makeTree()
  mkdirSync(join(links, 'config/product'))
  for (const path of [orderFile, partitionsFile])
    symlinkSync(path.split('/').at(-1)!, join(links, path))
  check(links, 'unresolvable optional declaration links are treated as absent', 0, kitOrder)
}

try {
  run()
  await suite.finish()
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
