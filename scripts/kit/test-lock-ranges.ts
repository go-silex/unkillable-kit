import './lib/hermetic-git-preload.ts'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git.ts'
import { copyTooling, declareOmission, LOADER_FILES } from './lib/omission-fixture.ts'
import { omissionPruningMismatch } from './lib/omitted-lock-rows.ts'
import { chomp, createSuite, run, tempDir } from './lib/self-test.ts'

const kitRoot = resolve(import.meta.dir, '../..')
const scanner = join(import.meta.dir, 'check-lock-ranges.ts')
const config = join(kitRoot, 'config/kit/bunfig.gates.toml')
const bunFlags = ['--no-env-file', `--config=${config}`]
const tmp = tempDir('lock-ranges.')
const home = join(tmp, 'suite-home')
const cache = join(tmp, 'suite-cache')
const suite = createSuite('Lock ranges summary')
const env: NodeJS.ProcessEnv = {
  ...hermeticGitEnv({
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    BUN_INSTALL_CACHE_DIR: cache,
  }),
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
}

function mkdir(...paths: string[]) {
  for (const path of paths) mkdirSync(path, { recursive: true })
}

function command(cmd: string, args: string[], cwd = kitRoot, overrides: NodeJS.ProcessEnv = {}) {
  return run(cmd, args, { cwd, env: { ...env, ...overrides }, mergeOutput: true })
}

type Result = { code: number; stdout: string }

function expect(result: Result, code: number, ...markers: string[]) {
  assert.equal(result.code, code, result.stdout)
  for (const marker of markers) {
    assert.ok(
      result.stdout.includes(marker),
      `Missing ${JSON.stringify(marker)} in:\n${result.stdout}`,
    )
  }
}

function reportMaterializeCase(label: string, result: Result, marker: string) {
  const last = chomp(result.stdout).split('\n').at(-1) ?? ''
  if (
    label === 'raw paths' &&
    result.code === 0 &&
    last.startsWith('SKIP: raw-path test skipped (filesystem refused non-UTF-8 names: ')
  ) {
    // biome-ignore lint/suspicious/noSkippedTests: self-test harness skip report for a filesystem that refuses the fixture, not a disabled test — DEBT:self-test-suite-skip
    suite.skip(last.slice('SKIP: '.length))
    return
  }
  const pass = result.code === 0 && result.stdout.includes(marker)
  suite.report(pass ? last.replace(/^PASS: /, '') : label, pass, result.stdout)
}

function git(tree: string, ...args: string[]) {
  // Blob comparisons below must see the bytes on Git's stdout, not text or stderr.
  const result = spawnSync('git', args, { cwd: tree, env })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr?.toString())
  return result.stdout
}

function commit(tree: string, message: string, ...paths: string[]) {
  git(tree, 'add', ...(paths.length ? paths : ['-A']))
  git(tree, 'commit', '-qm', message)
}

function copyTree(from: string, name: string) {
  const tree = join(tmp, name)
  cpSync(from, tree, { recursive: true, verbatimSymlinks: true })
  return tree
}
function copyScanner(tree: string) {
  // The probe reads omitted Kit Apps through the loader (ADR-0027 open point 4).
  copyTooling(kitRoot, tree, [
    'scripts/kit/check-lock-ranges.ts',
    'scripts/kit/lib/materialize-tree.ts',
    'scripts/kit/lib/omitted-lock-rows.ts',
    ...LOADER_FILES,
  ])
}

function runCheck(tree: string, overrides: NodeJS.ProcessEnv = {}) {
  // Intentional bare launch: several cases exercise the working tree's Bun config or .env.
  return command('bun', ['scripts/kit/check-lock-ranges.ts'], tree, {
    LOCK_RANGES_ROOT: undefined,
    ...overrides,
  })
}

function helper(
  name: string,
  args: string[],
  flags: string[] = [],
  overrides: NodeJS.ProcessEnv = {},
) {
  const script = join(import.meta.dir, 'lib', `${name}.ts`)
  return command('bun', [...flags, script, ...args], kitRoot, overrides)
}

// Runner-owned area: process.exit skips finally, so the tree can only remain here.
function isolatedHelper(name: string, args: string[], leakPrefix: string): Result {
  const scratch = join(tmp, `${leakPrefix}proof`)
  mkdir(scratch)
  let result: Result
  try {
    result = helper(name, args, [], { TMPDIR: scratch, TMP: scratch, TEMP: scratch })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result = { code: 1, stdout: `${message}\n` }
  }
  const leaked = readdirSync(scratch).filter((entry) => entry.startsWith(leakPrefix))
  rmSync(scratch, { recursive: true, force: true })
  if (leaked.length === 0) return result
  return { code: 1, stdout: `${result.stdout}FAIL: temporary tree remains: ${leaked.join(', ')}\n` }
}

function materializeScript(snapshot: string) {
  const materializer = join(import.meta.dir, 'lib/materialize-tree.ts')
  return `import { materializeTree } from ${JSON.stringify(materializer)};
    await materializeTree(process.cwd(), 'HEAD', ${JSON.stringify(snapshot)})`
}

function replaceIn(path: string, before: string | RegExp, after: string) {
  const text = readFileSync(path, 'utf8')
  const changed = text.replace(before, after)
  assert.notEqual(changed, text, `Mutation did not match ${path}: ${before}`)
  writeFileSync(path, changed)
  return changed
}

function mutateScanner(tree: string, before: string | RegExp, after: string) {
  return replaceIn(join(tree, 'scripts/kit/check-lock-ranges.ts'), before, after)
}

function writeLock(tree: string, lock: string) {
  mkdir(tree)
  writeFileSync(join(tree, 'bun.lock'), lock)
}

function scanFixture(name: string, tree: string, code: number, ...markers: string[]) {
  suite.test(name, () => {
    expect(command('bun', [scanner], kitRoot, { LOCK_RANGES_ROOT: tree }), code, ...markers)
  })
}

function lockFixture(
  id: string,
  workspaces: Record<string, object>,
  packages: Record<string, unknown[]>,
  overrides?: Record<string, string>,
) {
  const tree = join(tmp, id)
  writeLock(
    tree,
    `${JSON.stringify({ lockfileVersion: 1, overrides, workspaces, packages }, null, 2)}\n`,
  )
  return tree
}

const pinned = (identity: string) => [identity, '', {}, 'sha512-fixture']
const fixture = { name: 'fixture' }
const web = { name: 'acme-web' }
const rewrite = 'candidate bun.lock changes on install'
const warming = 'warm the Bun cache'
const suppressed = 'suppresses lock writes'
const nonCanonical = 'not in the form Bun writes'

async function selfTest() {
  mkdir(home, cache)
  console.log('== Lock ranges self-test ==')
  const clean = join(tmp, 'clean')
  writeLock(
    clean,
    `{
    "lockfileVersion": 1,
    // bun.lock is JSONC: comments and trailing commas are legal.
    "workspaces": {
      "": { "name": "fixture", "dependencies": { "left-pad": "^1.0.0", "@kit/ui": "workspace:*", }, },
      "apps/acme-web": { "name": "acme-web", "dependencies": { "@tanstack/react-hotkeys": "^0.12.0", }, },
    },
    "packages": {
      "left-pad": ["left-pad@1.3.0", "", {}, "sha512-fixture"],
      "@tanstack/react-hotkeys": ["@tanstack/react-hotkeys@0.12.0", "", {}, "sha512-fixture"],
    },
  }\n`,
  )
  scanFixture(
    'clean tree',
    clean,
    0,
    'check-lock-ranges: OK (2 workspace(s), 2 range(s) checked, 1 skipped)',
  )

  const hotkeyWorkspaces = {
    '': fixture,
    'apps/acme-web': { ...web, dependencies: { '@tanstack/react-hotkeys': '^0.10.0' } },
  }
  const hotkeys = { '@tanstack/react-hotkeys': pinned('@tanstack/react-hotkeys@0.12.0') }
  scanFixture(
    'hoisted resolution outside workspace range',
    lockFixture('hoisted-outside', hotkeyWorkspaces, hotkeys),
    1,
    'apps/acme-web',
    '@tanstack/react-hotkeys',
    '^0.10.0',
    '0.12.0',
    'run `bun update @tanstack/react-hotkeys` from apps/acme-web',
    'check-lock-ranges: FAIL (1 finding(s))',
  )

  // An in-range version under a different name cannot satisfy the declared dependency.
  scanFixture(
    'a lock entry naming another package fails',
    lockFixture(
      'foreign-name',
      {
        '': { ...fixture, dependencies: { 'left-pad': '^1.0.0' } },
      },
      { 'left-pad': pinned('right-pad@1.3.0') },
    ),
    1,
    'lock entry is package right-pad, not left-pad',
    'check-lock-ranges: FAIL (1 finding(s))',
  )

  scanFixture(
    'a spaced comparator is a range',
    lockFixture(
      'spaced-comparator',
      {
        '': { ...fixture, dependencies: { 'left-pad': '>= 1.0.0 < 2', 'right-pad': '^ 2.0.0' } },
      },
      { 'left-pad': pinned('left-pad@1.3.0'), 'right-pad': pinned('right-pad@1.3.0') },
    ),
    1,
    'right-pad spec "^ 2.0.0" resolved 1.3.0; does not satisfy the range',
    'check-lock-ranges: FAIL (1 finding(s))',
  )

  scanFixture(
    'nested in-range wins over hoisted out-of-range',
    lockFixture('nested-wins', hotkeyWorkspaces, {
      '@tanstack/react-hotkeys': ['@tanstack/react-hotkeys@0.12.0', '', {}, 'sha512-hoisted'],
      'acme-web/@tanstack/react-hotkeys': [
        '@tanstack/react-hotkeys@0.10.1',
        '',
        {},
        'sha512-nested',
      ],
    }),
    0,
    'check-lock-ranges: OK (2 workspace(s), 1 range(s) checked, 0 skipped)',
  )

  const vite = { vite: pinned('vite@8.3.0') }
  scanFixture(
    'root override admits a version the declared range rejects',
    lockFixture(
      'override-admits',
      {
        '': { ...fixture, dependencies: { vite: '^8.3.1' } },
      },
      vite,
      { vite: '^8.3.0' },
    ),
    0,
    'check-lock-ranges: OK (1 workspace(s), 1 range(s) checked, 0 skipped)',
  )
  scanFixture(
    'root override rejects the resolved version',
    lockFixture(
      'override-rejects',
      {
        '': { ...fixture, dependencies: { vite: '^8.3.0' } },
      },
      vite,
      { vite: '^7.0.0' },
    ),
    1,
    '(override)',
    '^7.0.0',
    '8.3.0',
    'fix the override or the lock',
    'check-lock-ranges: FAIL (1 finding(s))',
  )

  scanFixture(
    'devDependencies are checked',
    lockFixture(
      'dev',
      {
        '': fixture,
        'packages/ui': { name: '@kit/ui', devDependencies: { vitest: '^4.0.0' } },
      },
      { vitest: pinned('vitest@5.0.2') },
    ),
    1,
    'packages/ui devDependencies: vitest',
    '^4.0.0',
    '5.0.2',
    'run `bun update vitest` from packages/ui',
  )
  scanFixture(
    'optionalDependencies are checked',
    lockFixture(
      'optional',
      {
        '': fixture,
        'apps/acme-web': { ...web, optionalDependencies: { fsevents: '^1.0.0' } },
      },
      { fsevents: pinned('fsevents@2.3.3') },
    ),
    1,
    'apps/acme-web optionalDependencies: fsevents',
    '^1.0.0',
    '2.3.3',
    'run `bun update fsevents` from apps/acme-web',
  )

  for (const [name, id, dependency, spec] of [
    ['git shorthand owner/repo#ref is skipped', 'prefixless-git', 'shared', 'acme/shared-2#v1.2.0'],
    ['a path spec is skipped', 'prefixless-path', 'shared', '../shared-2'],
  ]) {
    scanFixture(
      name,
      lockFixture(
        id,
        {
          '': fixture,
          'apps/acme-web': { ...web, dependencies: { [dependency]: spec, zod: '1.0.0' } },
        },
        { zod: pinned('zod@1.0.0') },
      ),
      0,
      'check-lock-ranges: OK (2 workspace(s), 1 range(s) checked, 1 skipped)',
    )
  }

  scanFixture(
    'a spec that is not a range names a spec rewrite, not bun update',
    lockFixture(
      'not-a-range',
      {
        '': fixture,
        'apps/acme-web': { ...web, dependencies: { 'left-pad': '1.0.0 ~~ 2' } },
      },
      { 'left-pad': pinned('left-pad@1.0.0') },
    ),
    1,
    'left-pad spec "1.0.0 ~~ 2" resolved <none>; spec is not a checkable range',
    'write a semver range, or a form this gate skips (scripts/kit/check-lock-ranges.ts header), in apps/acme-web/package.json',
    "`bun update` cannot change a spec's form",
  )
  scanFixture(
    'missing resolution is a finding',
    lockFixture(
      'missing',
      {
        '': fixture,
        'apps/acme-web': { ...web, dependencies: { 'left-pad': '^1.0.0' } },
      },
      {},
    ),
    1,
    'left-pad',
    '^1.0.0',
    '<none>',
    'lock out of sync',
    'run `bun update left-pad` from apps/acme-web',
  )

  const empty = join(tmp, 'no-lock')
  mkdir(empty)
  scanFixture('missing bun.lock', empty, 1, 'check-lock-ranges: FAIL missing bun.lock')
  const bad = join(tmp, 'bad-lock')
  writeLock(bad, '{ not json,\n')
  scanFixture('unparseable bun.lock', bad, 1, 'check-lock-ranges: FAIL unparseable bun.lock')
  scanFixture(
    'a lock without the root workspace fails',
    lockFixture(
      'no-root-workspace',
      {
        'apps/acme-web': { ...web, dependencies: { zod: '^1.0.0' } },
      },
      { zod: pinned('zod@1.0.0') },
    ),
    1,
    'no root workspace ""',
  )
  scanFixture(
    'a scan that checks no range fails',
    lockFixture(
      'blind',
      {
        '': { ...fixture, dependencies: { '@kit/ui': 'workspace:*' } },
      },
      {},
    ),
    1,
    'no range checked — the scan is blind',
  )

  // Without the Root gate's BUN_OPTIONS, these test the real package.json launch flags alone.
  for (const [channel, id, files] of [
    ['a tree .env', 'dotenv', { '.env': 'LOCK_RANGES_ROOT=decoy\n' }],
    [
      'a tree bunfig.toml preload',
      'bunfig',
      {
        'bunfig.toml': 'preload = ["./preload.ts"]\n',
        'preload.ts': 'process.env.LOCK_RANGES_ROOT = "decoy"\n',
      },
    ],
  ] as const) {
    suite.test(`${channel} cannot re-point lock-ranges:check`, () => {
      const tree = lockFixture(
        id,
        { '': { ...fixture, dependencies: { 'left-pad': '^1.0.0' } } },
        {
          'left-pad': pinned('left-pad@2.0.0'),
        },
      )
      copyScanner(tree)
      mkdir(join(tree, 'decoy'), join(tree, 'config/kit'))
      copyFileSync(join(clean, 'bun.lock'), join(tree, 'decoy/bun.lock'))
      copyFileSync(config, join(tree, 'config/kit/bunfig.gates.toml'))
      const launch = JSON.parse(readFileSync(join(kitRoot, 'package.json'), 'utf8')).scripts[
        'lock-ranges:check'
      ]
      writeFileSync(
        join(tree, 'package.json'),
        JSON.stringify({ scripts: { 'lock-ranges:check': launch } }),
      )
      git(tree, 'init', '-q')
      commit(tree, 'decoy')
      for (const [path, body] of Object.entries(files)) writeFileSync(join(tree, path), body)
      expect(
        command('bun', ['run', 'lock-ranges:check'], tree, {
          BUN_OPTIONS: undefined,
          LOCK_RANGES_ROOT: undefined,
        }),
        1,
        'check-lock-ranges: FAIL',
        'left-pad',
      )
    })
  }

  const hoist = join(tmp, 'hoist-stable')
  const build = helper('build-hoist-fixture', [hoist, cache, scanner], bunFlags)
  expect(build, 0)
  process.stdout.write(build.stdout)
  writeFileSync(join(hoist, '.gitignore'), 'node_modules/\n.pkg/\n.hermetic-home/\n')
  for (const path of [
    'node_modules',
    '.pkg',
    '.hermetic-home',
    ...readdirSync(join(hoist, 'apps')).map((app) => `apps/${app}/node_modules`),
  ])
    rmSync(join(hoist, path), { recursive: true, force: true })
  copyScanner(hoist)
  // apps/c is the fixture's one Kit App, omittable so a Product fixture can declare it omitted.
  mkdir(join(hoist, 'config/kit'))
  writeFileSync(
    join(hoist, 'config/kit/zero-edit-zones.json'),
    `${JSON.stringify({ version: 1, protected_prefixes: ['apps/c/'], omittable_apps: ['c'] })}\n`,
  )
  git(hoist, 'init', '-q')
  commit(hoist, 'hoist-stable')

  const warmStart = performance.now()
  const warm = runCheck(hoist)
  const warmMs = Math.floor(performance.now() - warmStart)
  suite.test(`hoisting-only layout accepted (${warmMs}ms warm)`, () =>
    expect(warm, 0, 'check-lock-ranges: OK'),
  )

  // go-silex/unkillable-kit#42: an ordinary install rewrites either committed change.
  const removeTrusted = (tree: string) =>
    replaceIn(join(tree, 'bun.lock'), / {2}"trustedDependencies": \[\],\n/, '')
  const trust = copyTree(hoist, 'trust-rewrite')
  removeTrusted(trust)
  commit(trust, 'trust-mutant', 'bun.lock')
  suite.test('missing trustedDependencies fails on rewrite', () =>
    expect(runCheck(trust), 1, rewrite),
  )

  suite.test('removed tracked workspace manifest fails on rewrite', () => {
    const tree = copyTree(hoist, 'missing-workspace')
    rmSync(join(tree, 'apps/a/package.json'))
    commit(tree, 'missing-a')
    expect(runCheck(tree), 1, rewrite)
  })

  suite.test('deleting stability probe mutant killed', () => {
    const tree = copyTree(trust, 'probe-mutant')
    mutateScanner(tree, 'checkStability(root, tree)', '/* stability probe deleted */')
    expect(runCheck(tree), 0)
  })

  // ADR-0027 open point 4: a Product omitting apps/c keeps its inherited rows; Bun prunes them.
  const kitBase = chomp(git(hoist, 'rev-parse', 'HEAD').toString())
  function omitC(id: string) {
    const tree = copyTree(hoist, id)
    declareOmission(tree, kitBase, ['c'])
    commit(tree, `omit-c ${id}`)
    return tree
  }
  const pruning = 'prunes only the inherited rows of omitted Kit Apps (apps/c)'
  suite.test('declared omission: pruning of its inherited rows tolerated', () =>
    expect(runCheck(omitC('omit-rows-kept')), 0, pruning, 'check-lock-ranges: OK'),
  )
  suite.test('declared omission: lock already pruned accepted as stable', () => {
    const tree = omitC('omit-rows-pruned')
    expect(command('bun', ['install', '--offline', '--ignore-scripts'], tree), 0)
    assert.doesNotMatch(readFileSync(join(tree, 'bun.lock'), 'utf8'), /"apps\/c"/)
    commit(tree, 'pruned', 'bun.lock')
    const result = runCheck(tree)
    expect(result, 0, 'check-lock-ranges: OK')
    assert.ok(!result.stdout.includes(pruning), result.stdout)
  })
  suite.test('absent inherited blob cleaned up after offline failure', () => {
    const tree = copyTree(hoist, 'absent-inherited-blob')
    git(tree, 'rm', '-q', 'bun.lock')
    commit(tree, 'no lock')
    git(tree, 'checkout', '-q', 'HEAD~1', '--', 'bun.lock')
    declareOmission(tree, chomp(git(tree, 'rev-parse', 'HEAD').toString()), ['c'])
    commit(tree, 'omit')
    const result = runCheck(tree, { TMPDIR: tmp, TMP: tmp, TEMP: tmp })
    const leaked = readdirSync(tmp).filter((name) => name.startsWith('lock-stability-'))
    for (const name of leaked) rmSync(join(tmp, name), { recursive: true, force: true })
    expect(result, 1, 'missing candidate bun.lock')
    assert.equal(leaked.length, 0, leaked.join(','))
  })
  suite.test('declared omission does not hide other drift', () => {
    const tree = omitC('omit-plus-drift')
    removeTrusted(tree)
    commit(tree, 'drift', 'bun.lock')
    expect(runCheck(tree), 1, rewrite, 'top-level trustedDependencies changed')
  })
  suite.test('declared omission does not hide an orphan row', () => {
    const tree = omitC('omit-plus-orphan')
    const lock = join(tree, 'bun.lock')
    // The hoist fixture writes its lock as plain JSON.
    const row = JSON.parse(readFileSync(lock, 'utf8')).packages['c/kit-pin']
    assert.ok(Array.isArray(row), 'hoist fixture must nest kit-pin under c')
    replaceIn(lock, '"packages": {\n', `"packages": {\n    "0-orphan": ${JSON.stringify(row)},\n`)
    commit(tree, 'orphan', 'bun.lock')
    expect(runCheck(tree), 1, rewrite, 'package 0-orphan is reachable from no workspace')
  })
  suite.test('declared omission: an edited omitted row fails', () => {
    const tree = omitC('omit-edited-row')
    replaceIn(join(tree, 'bun.lock'), /("apps\/c": \{[^}]*"kit-pin": ")1\.0\.1"/, '$1^1.0.1"')
    commit(tree, 'edited', 'bun.lock')
    expect(runCheck(tree), 1, rewrite, 'apps/c differs from the inherited Kit lock')
  })
  suite.test('undeclared Kit App removal refused by the loader', () => {
    const tree = copyTree(hoist, 'undeclared-c')
    rmSync(join(tree, 'apps/c'), { recursive: true })
    commit(tree, 'undeclared')
    expect(runCheck(tree), 1, 'c: undeclared omission')
  })
  function editLockRow(
    tree: string,
    find: (key: string, row: unknown[]) => boolean,
    row: unknown[],
  ) {
    const path = join(tree, 'bun.lock')
    // The hoist fixture writes its lock as plain JSON.
    const lock = JSON.parse(readFileSync(path, 'utf8'))
    const key = Object.keys(lock.packages).find((name) => find(name, lock.packages[name]))
    assert.ok(key, 'hoist fixture must hold the row to edit')
    lock.packages[key] = row
    writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`)
    commit(tree, 'edited row', 'bun.lock')
    return key
  }
  suite.test('declared omission: an edited omitted link row fails', () => {
    const tree = omitC('omit-edited-link')
    const key = editLockRow(tree, (_key, row) => row[0] === `${_key}@workspace:apps/c`, [
      'edited-name@workspace:apps/c',
    ])
    expect(runCheck(tree), 1, rewrite, `package ${key} differs from the inherited Kit lock`)
  })
  suite.test('declared omission: an edited row only the omitted App reaches fails', () => {
    const tree = omitC('omit-edited-integrity')
    const row = JSON.parse(readFileSync(join(tree, 'bun.lock'), 'utf8')).packages['c/kit-pin']
    editLockRow(tree, (key) => key === 'c/kit-pin', [...row.slice(0, -1), 'sha512-edited'])
    expect(runCheck(tree), 1, rewrite, 'package c/kit-pin differs from the inherited Kit lock')
  })
  suite.test('declaration absent from the probed candidate refused', () => {
    const tree = omitC('omit-worktree-only')
    git(tree, 'rm', '-q', '--cached', 'config/product/omitted-kit-apps.json')
    git(tree, 'commit', '-qm', 'declaration only in the worktree')
    expect(
      runCheck(tree),
      1,
      'config/product/omitted-kit-apps.json differs between the checkout and the probed candidate',
    )
  })

  // Bun-written pairs (Bun 1.4.5): a kept package's optional dependency or peer reached a row only
  // the omitted workspace pinned; the install prunes it and clears the `unresolved` marker.
  const fixtureRegistry = 'https://registry.example.invalid'
  const row = (name: string, info: Record<string, unknown>) => [
    `${name}@1.0.0`,
    `${fixtureRegistry}/${name}/-/fixture.tgz`,
    info,
    `sha512-${name}`,
  ]
  const optionalLock = (kept: string, info: Record<string, unknown>, omitted: boolean) =>
    JSON.stringify({
      lockfileVersion: 2,
      configVersion: 1,
      workspaces: {
        '': { name: 'fixture-root', dependencies: { [kept]: '1.0.0' } },
        ...(omitted && {
          'apps/omitted': {
            name: '@fixture/omitted',
            dependencies: { '@fixture/optional': '1.0.0' },
          },
        }),
      },
      packages: {
        ...(omitted && {
          '@fixture/omitted': ['@fixture/omitted@workspace:apps/omitted'],
          '@fixture/optional': row('@fixture/optional', {}),
        }),
        [kept]: row(kept, info),
      },
    })
  for (const [kind, kept, info, marker] of [
    [
      'optional dependency',
      '@fixture/optional-unresolved',
      { optionalDependencies: { '@fixture/optional': '^2.0.0' } },
      { unresolved: ['@fixture/optional'] },
    ],
    [
      'optional peer',
      '@fixture/optional-peer-unresolved',
      {
        peerDependencies: { '@fixture/optional': '^2.0.0' },
        optionalPeers: ['@fixture/optional'],
      },
      {},
    ],
  ] as const) {
    suite.test(`declared omission: Bun's prune of an unresolved ${kind} tolerated`, () => {
      const before = optionalLock(kept, { ...info, ...marker }, true)
      const after = optionalLock(kept, info, false)
      const omission = { paths: ['apps/omitted'], inheritedLock: () => before }
      assert.equal(omissionPruningMismatch(before, after, omission), undefined)
      // A required edge to the pruned row is drift, not pruning.
      const pinned = { dependencies: { '@fixture/optional': '1.0.0' } }
      const required = optionalLock(kept, pinned, true)
      const lost = optionalLock(kept, pinned, false)
      assert.equal(
        omissionPruningMismatch(required, lost, { ...omission, inheritedLock: () => required }),
        `${kept}: @fixture/optional no longer resolves`,
      )
      // Only the marker of the pruned optional candidate may go; any other marker change is drift.
      const unrelated = { unresolved: [...('unresolved' in marker ? marker.unresolved : []), 'x'] }
      const marked = optionalLock(kept, { ...info, ...unrelated }, true)
      assert.equal(
        omissionPruningMismatch(marked, after, { ...omission, inheritedLock: () => marked }),
        `package ${kept} no longer lists x as unresolved`,
      )
      const relisted = optionalLock(kept, { ...info, unresolved: ['x'] }, false)
      assert.equal(
        omissionPruningMismatch(before, relisted, omission),
        `package ${kept} now lists x as unresolved`,
      )
    })
  }

  // Bun 1.4.5 drops the patch entry of a version that only the pruned workspace installed. The
  // patched package belongs to the omitted App, to a carried App, or to both (shared).
  type Owner = 'omitted' | 'present' | 'shared'
  const patchedLock = (
    omitted: boolean,
    patched: string[],
    { owner = 'omitted' as Owner, path = 'fixture.patch', keptInfo = {} } = {},
  ) => {
    const uses = { dependencies: { '@fixture/patched': '1.0.0' } }
    return JSON.stringify({
      lockfileVersion: 2,
      configVersion: 1,
      workspaces: {
        '': { name: 'fixture-root', dependencies: { '@fixture/kept': '1.0.0' } },
        'apps/present': { name: '@fixture/present', ...(owner !== 'omitted' && uses) },
        ...(omitted && {
          'apps/omitted': { name: '@fixture/omitted', ...(owner !== 'present' && uses) },
        }),
      },
      patchedDependencies: Object.fromEntries(patched.map((name) => [`${name}@1.0.0`, path])),
      packages: {
        '@fixture/present': ['@fixture/present@workspace:apps/present'],
        ...(omitted && { '@fixture/omitted': ['@fixture/omitted@workspace:apps/omitted'] }),
        ...((omitted || owner !== 'omitted') && {
          '@fixture/patched': row('@fixture/patched', {}),
        }),
        '@fixture/kept': row('@fixture/kept', keptInfo),
      },
    })
  }
  const both = ['@fixture/kept', '@fixture/patched']
  const prune = (before: string, after: string, inherited = before) =>
    omissionPruningMismatch(before, after, {
      paths: ['apps/omitted'],
      inheritedLock: () => inherited,
    })
  const dropped = (spec: string) =>
    `top-level patchedDependencies changed: ${spec}@1.0.0 dropped, but not only omitted Kit Apps install it`
  suite.test('declared omission: the patch entry of an omitted-only version tolerated', () => {
    const before = patchedLock(true, both)
    assert.equal(prune(before, patchedLock(false, ['@fixture/kept'])), undefined)
    // Every other entry stays: dropped, edited, or unlike the inherited Kit lock, it is drift.
    assert.equal(prune(before, patchedLock(false, [])), dropped('@fixture/kept'))
    assert.equal(
      prune(before, patchedLock(false, ['@fixture/kept'], { path: 'edited.patch' })),
      'top-level patchedDependencies changed',
    )
    assert.equal(
      prune(
        before,
        patchedLock(false, ['@fixture/kept']),
        patchedLock(true, both, { path: 'inherited.patch' }),
      ),
      'patchedDependencies @fixture/patched@1.0.0 differs from the inherited Kit lock; a Product never edits the rows of an omitted Kit App (bun install prunes them)',
    )
  })
  for (const owner of ['present', 'shared'] as const)
    suite.test(`declared omission: a missing patch entry of a ${owner} App's version fails`, () => {
      const before = patchedLock(true, both, { owner })
      const after = patchedLock(false, ['@fixture/kept'], { owner })
      assert.equal(prune(before, after), dropped('@fixture/patched'))
      assert.equal(prune(before, patchedLock(false, both, { owner })), undefined)
    })

  const keptInfo = {
    peerDependencies: { '@fixture/patched': '1.0.0' },
    optionalPeers: ['@fixture/patched'],
  }
  suite.test('declared omission: an optional peer request does not retain a patch', () => {
    const before = patchedLock(true, both, { keptInfo })
    const after = patchedLock(false, ['@fixture/kept'], { keptInfo })
    assert.equal(prune(before, after), undefined)
  })
  suite.test(
    'declared omission: a version installed independently of an optional peer retains its patch',
    () => {
      const before = patchedLock(true, both, { owner: 'shared', keptInfo })
      const after = patchedLock(false, ['@fixture/kept'], { owner: 'shared', keptInfo })
      assert.equal(prune(before, after), dropped('@fixture/patched'))
      const lostProvider = patchedLock(false, ['@fixture/kept'], { keptInfo })
      assert.equal(prune(before, lostProvider), dropped('@fixture/patched'))
    },
  )

  for (const mode of ['literal', 'escaped', 'nested']) {
    suite.test(`duplicate keys refused (${mode})`, () => {
      const tree = copyTree(hoist, `dup-${mode}`)
      expect(helper('inject-lock-duplicate', [join(tree, 'bun.lock'), mode], bunFlags), 0)
      commit(tree, `dup-${mode}`, 'bun.lock')
      const overrides = mode === 'escaped' ? { TMPDIR: join(tree, 'node_modules/.cache/tmp') } : {}
      if (overrides.TMPDIR) mkdir(overrides.TMPDIR)
      expect(runCheck(tree, overrides), 1, 'ambiguous bun.lock')
    })
  }

  suite.test('malformed JSONC fails closed', () => {
    const tree = copyTree(hoist, 'bad-jsonc')
    writeLock(tree, '{ "lockfileVersion": 1, "workspaces": { "", },\n')
    commit(tree, 'bad', 'bun.lock')
    expect(runCheck(tree), 1, 'unparseable bun.lock')
  })

  suite.test('no-strict-key mutant killed', () => {
    const tree = copyTree(join(tmp, 'dup-literal'), 'dup-mutant')
    const changed = mutateScanner(tree, /assertLockShape\([^\n]+\)\n/g, '')
    assert.doesNotMatch(changed, /assertLockShape\(/)
    const result = runCheck(tree)
    assert.ok(!result.stdout.includes('ambiguous bun.lock'), result.stdout)
  })

  suite.test('HOME frozenLockfile cannot hide trustedDependencies rewrite', () => {
    const frozenHome = join(tmp, 'frozen-home')
    mkdir(frozenHome)
    writeFileSync(join(frozenHome, '.bunfig.toml'), '[install]\nfrozenLockfile = true\n')
    expect(runCheck(trust, { HOME: frozenHome, XDG_CONFIG_HOME: frozenHome }), 1, rewrite)
  })

  // These non-canonical shapes are in the committed blob, not just the working copy.
  for (const [kind, mutate] of Object.entries({
    cr: (text: string) => text.replaceAll('\n', '\r\n'),
    bom: (text: string) => `\xef\xbb\xbf${text}`,
    comment: (text: string) => `{\n  // comment${text.slice(1)}`,
    crdup: (text: string) => {
      const index = text.indexOf('"packages":')
      assert.ok(index > 0, 'canonical duplicate fixture: missing packages')
      return text.slice(0, index) + '// hide\r  "packages": {},\n  ' + text.slice(index)
    },
  })) {
    suite.test(`non-canonical lock refused (${kind})`, () => {
      const tree = copyTree(hoist, `canon-${kind}`)
      const lock = join(tree, 'bun.lock')
      writeFileSync(lock, mutate(readFileSync(lock, 'latin1')), 'latin1')
      commit(tree, `canon-${kind}`, 'bun.lock')
      expect(runCheck(tree), 1, nonCanonical)
    })
  }

  suite.test('CRLF working copy of LF-committed lock accepted', () => {
    const tree = copyTree(hoist, 'crlf-working')
    const lock = join(tree, 'bun.lock')
    git(tree, 'config', 'core.autocrlf', 'true')
    rmSync(lock)
    git(tree, 'checkout', '--', 'bun.lock')
    // Force conversion even if Git reports only i/lf (index) or w/mixed (worktree).
    const text = readFileSync(lock, 'latin1')
    const lf = text.replaceAll('\r\n', '\n')
    assert.ok(
      lf.includes('\n') && !lf.includes('\r'),
      'fixture must have LF line endings to convert',
    )
    const crlf = lf.replaceAll('\n', '\r\n')
    if (text !== crlf) writeFileSync(lock, crlf, 'latin1')
    assert.match(git(tree, 'ls-files', '--eol', 'bun.lock').toString(), /i\/lf\s+w\/crlf\b/)
    assert.ok(
      !git(tree, 'cat-file', 'blob', 'HEAD:bun.lock').includes(13),
      'HEAD blob must not contain CR',
    )
    expect(runCheck(tree), 0)
  })

  const baseBunfig = readFileSync(join(hoist, 'bunfig.toml'), 'utf8').replace(/\n+$/, '')
  const registry = /registry = "([^"]*)"/.exec(baseBunfig)?.[1]
  assert.ok(registry, 'hoist fixture must configure the loopback registry')
  const suppressingBunfigs = {
    frozen: `${baseBunfig}\nfrozenLockfile = true\n`,
    quoted: baseBunfig.replaceAll('[install]', '[install]\n"frozenLockfile" = true'),
    dotted: `install.registry = "${registry}"\ninstall.minimumReleaseAge = 259200\ninstall.frozenLockfile = true\n`,
    inline: `install = { frozenLockfile = true, registry = "${registry}", minimumReleaseAge = 259200 }\n`,
    dry: `${baseBunfig}\ndryRun = true\n`,
    savefalse: `[install.lockfile]\nsave = false\n${baseBunfig}`,
  }
  function suppressionFixture(id: string, bunfig: string) {
    const tree = copyTree(hoist, id)
    writeFileSync(join(tree, 'bunfig.toml'), bunfig)
    commit(tree, id, 'bunfig.toml')
    return tree
  }
  for (const [kind, bunfig] of Object.entries(suppressingBunfigs)) {
    const tree = suppressionFixture(`suppress-${kind}`, bunfig)
    const start = performance.now()
    const result = runCheck(tree)
    const ms = Math.floor(performance.now() - start)
    suite.test(`write-suppression detected (${kind}) (${ms}ms)`, () =>
      expect(result, 1, suppressed),
    )
  }

  // CI's cache after a frozen install has tarballs but may lack *.npm manifests.
  const manifestless = copyTree(cache, 'manifestless-cache')
  function npmManifests(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (!entry.name.endsWith('.npm')) return entry.isDirectory() ? npmManifests(path) : []
      assert.ok(!entry.isDirectory(), `Expected a cache manifest, not a directory: ${path}`)
      return [path]
    })
  }
  for (const file of npmManifests(manifestless)) rmSync(file)
  const mlEnv = { BUN_INSTALL_CACHE_DIR: manifestless }
  suite.test('full check with manifest-less cache', () => {
    expect(runCheck(copyTree(hoist, 'manifestless-hoist'), mlEnv), 0, 'check-lock-ranges: OK')
  })
  for (const [kind, bunfig] of Object.entries(suppressingBunfigs)) {
    suite.test(`write-suppression still detected under manifest-less cache (${kind})`, () => {
      const tree = suppressionFixture(`suppress-ml-${kind}`, bunfig)
      expect(runCheck(tree, mlEnv), 1, suppressed)
    })
  }
  suite.test('overrides canary mutant killed by manifest-less cache', () => {
    const tree = copyTree(hoist, 'overrides-canary-mutant')
    mutateScanner(
      tree,
      'parsed.trustedDependencies = [CANARY_SENTINEL]',
      `const prior = parsed.overrides && typeof parsed.overrides === "object" && !Array.isArray(parsed.overrides) ? { ...(parsed.overrides as Record<string, unknown>) } : {};
  parsed.overrides = { ...prior, [CANARY_SENTINEL]: "0.0.0" }`,
    )
    expect(runCheck(tree, mlEnv), 1, suppressed)
  })
  suite.test('root-level frozenLockfile ignored (not refused)', () => {
    const tree = suppressionFixture('root-frozen', `frozenLockfile = true\n${baseBunfig}`)
    expect(runCheck(tree), 0)
  })

  suite.test('export-ignore workspace still present in probe and fails', () => {
    const tree = copyTree(hoist, 'export-ignore')
    mkdir(join(tree, 'apps/d'))
    writeFileSync(
      join(tree, 'apps/d/package.json'),
      '{"name":"d","dependencies":{"kit-pin":"1.0.1"}}\n',
    )
    writeFileSync(join(tree, '.gitattributes'), 'apps/d/ export-ignore\n')
    commit(tree, 'export-ignore')
    expect(runCheck(tree), 1, rewrite)
  })

  const attrs = copyTree(hoist, 'raw-attrs')
  writeFileSync(
    join(attrs, '.gitattributes'),
    ['bun.lock text eol=crlf', 'apps/a/package.json ident', 'secret.txt filter=kitcanary', ''].join(
      '\n',
    ),
  )
  writeFileSync(join(attrs, 'secret.txt'), 'plain\n')
  const manifest = join(attrs, 'apps/a/package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  pkg.description = '$Id$'
  writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`)
  commit(attrs, 'attrs')
  git(attrs, 'config', 'filter.kitcanary.smudge', 'sed s/plain/SMUDGED/')
  git(attrs, 'config', 'filter.kitcanary.clean', 'cat')
  suite.test('raw checkout keeps blob bytes (eol=crlf, ident, smudge)', () => {
    const snap = join(tmp, 'attrs-snapshot')
    mkdir(snap)
    expect(command('bun', ['-e', materializeScript(snap)], attrs), 0)
    for (const path of ['bun.lock', 'apps/a/package.json', 'secret.txt']) {
      assert.deepEqual(
        readFileSync(join(snap, path)),
        git(attrs, 'cat-file', 'blob', `HEAD:${path}`),
        path,
      )
    }
  })
  suite.test('eol=crlf/ident tree still install-stable', () => expect(runCheck(attrs), 0))

  // The pivot is dangling in the disposable snapshot, whatever the external file contains.
  suite.test('symlink pivot chain fails independently of external file (rc=1)', () => {
    const tree = copyTree(hoist, 'symlink-chain')
    const manifest = join(tree, 'apps/b/package.json')
    rmSync(manifest)
    symlinkSync('pivot/../../b.json', manifest)
    symlinkSync('../..', join(tree, 'apps/b/pivot'))
    const external = join(tmp, 'b.json')
    writeFileSync(external, '{"name":"b","dependencies":{"kit-pin":"9.9.9"}}\n')
    commit(tree, 'symlink-chain')
    const wrong = runCheck(tree)
    writeFileSync(external, '{"name":"b","dependencies":{"kit-pin":"1.0.0"}}\n')
    const right = runCheck(tree)
    expect(wrong, 1)
    expect(right, 1)
  })
  suite.test('absolute outside symlink refused', () => {
    const tree = copyTree(hoist, 'abs-outside')
    const outside = join(tmp, 'outside-manifest')
    const external = join(outside, 'package.json')
    const manifest = join(tree, 'apps/a/package.json')
    mkdir(outside)
    writeFileSync(external, '{"name":"a","dependencies":{"kit-pin":"1.0.1"}}\n')
    rmSync(manifest)
    symlinkSync(external, manifest)
    commit(tree, 'abs-outside')
    const before = runCheck(tree)
    writeFileSync(external, '{"name":"a","dependencies":{"kit-pin":"9.9.9"}}\n')
    const after = runCheck(tree)
    for (const result of [before, after]) expect(result, 1, 'symlink escapes snapshot')
  })
  suite.test('in-tree shared-manifest symlink accepted', () => {
    const tree = copyTree(hoist, 'ordinary-symlink')
    const shared = 'config/product/workspace-manifests'
    const manifest = join(tree, 'apps/b/package.json')
    mkdir(join(tree, shared))
    renameSync(manifest, join(tree, shared, 'b.json'))
    symlinkSync(`../../${shared}/b.json`, manifest)
    commit(tree, 'ordinary-symlink')
    expect(runCheck(tree), 0)
  })

  const dotenvCache = copyTree(hoist, 'dotenv-cache-select')
  const populated = copyTree(cache, 'populated-cache')
  const emptyHome = join(tmp, 'empty-default-home')
  mkdir(emptyHome, join(tmp, 'empty-default-cache'), join(dotenvCache, '.hermetic-home'))
  writeFileSync(join(dotenvCache, '.env'), `BUN_INSTALL_CACHE_DIR=${populated}\n`)
  commit(dotenvCache, 'dotenv-cache', '.env')
  const noExplicitCache = {
    BUN_INSTALL_CACHE_DIR: undefined,
    HOME: emptyHome,
    XDG_CONFIG_HOME: emptyHome,
  }
  suite.test('.env-selected cache used when default cache is empty', () => {
    expect(runCheck(dotenvCache, noExplicitCache), 0)
  })
  suite.test('under the Root gate, the .env-selected cache is still used', () => {
    expect(
      runCheck(dotenvCache, {
        ...noExplicitCache,
        BUN_INSTALL: undefined,
        BUN_OPTIONS: '--no-env-file',
        ROOT_GATE_INVOKER_BUN_OPTIONS: '',
      }),
      0,
    )
  })
  suite.test("the invoker's own --no-env-file keeps .env out of the cache resolution", () => {
    const tree = copyTree(dotenvCache, 'dotenv-cache-optout')
    const optoutHome = join(tmp, 'optout-home')
    const install = join(optoutHome, '.bun/install')
    const emptyCache = join(tmp, 'optout-empty-cache')
    mkdir(install, emptyCache)
    cpSync(cache, join(install, 'cache'), { recursive: true, verbatimSymlinks: true })
    writeFileSync(join(tree, '.env'), `BUN_INSTALL_CACHE_DIR=${emptyCache}\n`)
    commit(tree, 'dotenv-cache-optout', '.env')
    expect(
      runCheck(tree, {
        ...noExplicitCache,
        HOME: optoutHome,
        XDG_CONFIG_HOME: optoutHome,
        BUN_INSTALL: undefined,
        BUN_OPTIONS: '--no-env-file --no-env-file',
        ROOT_GATE_INVOKER_BUN_OPTIONS: '--no-env-file',
      }),
      0,
    )
  })

  suite.test('large tracked file streams through materialize', () => {
    const tree = copyTree(hoist, 'large-file')
    writeFileSync(join(tree, 'big.bin'), Buffer.alloc(4 * 1024 * 1024))
    commit(tree, 'large', 'big.bin')
    expect(runCheck(tree), 0)
  })
  suite.test('--lockfile-only comparison mutant killed', () => {
    const tree = copyTree(hoist, 'lockfile-only-mutant')
    mutateScanner(
      tree,
      "['--no-env-file', 'install', '--offline', '--ignore-scripts', '--cache-dir', cacheDir]",
      "['--no-env-file', 'install', '--lockfile-only', '--offline', '--ignore-scripts', '--cache-dir', cacheDir]",
    )
    expect(runCheck(tree), 1, rewrite)
  })

  const coldCache = join(tmp, 'hoist-cache-cold')
  mkdir(coldCache)
  const coldStart = performance.now()
  const cold = runCheck(hoist, { BUN_INSTALL_CACHE_DIR: coldCache })
  const coldMs = Math.floor(performance.now() - coldStart)
  suite.test(`cold empty cache fails closed (${coldMs}ms)`, () => expect(cold, 1, warming))

  // During an open merge, the index is unstable while HEAD retains the stable lock.
  const staged = copyTree(hoist, 'staged-vs-head')
  removeTrusted(staged)
  git(staged, 'add', 'bun.lock')
  writeFileSync(join(staged, '.git/MERGE_HEAD'), git(staged, 'rev-parse', 'HEAD'))
  suite.test('unstable staged lock fails despite stable HEAD', () =>
    expect(runCheck(staged), 1, rewrite),
  )
  suite.test('always-HEAD mutant killed', () => {
    const tree = copyTree(staged, 'head-mutant')
    const guard = "if (!existsSync(resolve(root, merge.stdout.toString().trim()))) return 'HEAD'"
    const writeTree = "  const tree = spawnSync('git', ['write-tree'], { cwd: root, env })"
    mutateScanner(tree, `${guard}\n${writeTree}`, `${guard}\n  return 'HEAD'\n${writeTree}`)
    expect(runCheck(tree), 0)
  })

  const mib = '128'
  suite.test(`paced writeExact streams and materialize preserves ${mib} MiB byte for byte`, () => {
    expect(
      helper('materialize-memory-selftest', [mib]),
      0,
      'PASS: writeExact streams paced chunks and materialize preserves blob bytes',
    )
  })
  const memoryMutant = join(tmp, 'mem-mutant/scripts/kit/lib')
  mkdir(memoryMutant)
  for (const name of ['materialize-tree.ts', 'materialize-memory-selftest.ts']) {
    copyFileSync(join(import.meta.dir, 'lib', name), join(memoryMutant, name))
  }
  expect(helper('patch-materialize-fullbuf-mutant', [join(memoryMutant, 'materialize-tree.ts')]), 0)
  const buffered = command('bun', ['./materialize-memory-selftest.ts', mib], memoryMutant)
  const bufferedOutput = chomp(buffered.stdout)
  suite.test(
    `full-buffer writeExact mutant killed by paced writer test: ${bufferedOutput.replace(/^FAIL: /, '')}`,
    () => {
      expect(buffered, 1)
      assert.ok(
        bufferedOutput.startsWith('FAIL: writeExact did not stream before next chunk ('),
        bufferedOutput,
      )
    },
  )

  // Keep the helpers' own case names, including the raw-path skip message on unsupported filesystems.
  for (const [label, result, marker] of [
    [
      'partial clone',
      isolatedHelper('materialize-partial-clone-selftest', [kitRoot, scanner], 'partial-'),
      'PASS: partial clone',
    ],
    ['raw paths', isolatedHelper('materialize-raw-paths-selftest', [hoist], 'rawpath-'), 'PASS:'],
  ] as const) {
    reportMaterializeCase(label, result, marker)
  }

  suite.test('short write fails closed', () => {
    const repo = join(tmp, 'short-write/repo')
    const out = join(tmp, 'short-write/out')
    mkdir(repo, out)
    git(repo, 'init', '-q')
    writeFileSync(join(repo, 'package.json'), '{}\n')
    writeFileSync(join(repo, 'bun.lock'), '{}\n')
    writeFileSync(join(repo, 'big.bin'), Buffer.alloc(8193))
    commit(repo, 'short-write')
    const script = materializeScript(out)
    // POSIX ulimit counts 512-byte blocks. Ignore SIGXFSZ so the writes surface EFBIG.
    const result = command(
      'sh',
      [
        '-c',
        'trap "" XFSZ && ulimit -f 16 && exec "$@"',
        'short-write',
        'bun',
        ...bunFlags,
        '-e',
        script,
      ],
      repo,
    )
    assert.notEqual(result.code, 0, result.stdout)
    assert.ok(result.stdout.includes('EFBIG'), result.stdout)
  })

  await suite.finish()
  console.log(`probe warm_ms=${warmMs} cold_ms=${coldMs}`)
  console.log(`suite HOME=${home} cache=${cache}`)
}

try {
  await selfTest()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
