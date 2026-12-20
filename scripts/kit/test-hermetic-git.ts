import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { copyLoader, declareOmission } from './lib/omission-fixture.ts'
import { chomp, createSuite, run, tempDir } from './lib/self-test'
import { packageScriptIssue, readPackageScripts } from './lib/self-test-launch-audit'

const kitRoot = resolve(import.meta.dirname, '../..')
const scripts = join(kitRoot, 'scripts/kit')
const suite = createSuite('hermetic-git')
const tmp = tempDir('hermetic-git.')
const emptyConfig = join(tmp, 'bootstrap.config')
writeFileSync(emptyConfig, '', { flag: 'wx', mode: 0o600 })

// The recurrence guard must remain safe even when the helper under test fails to scrub a hook's env.
const clean: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(args: string[], env = clean) {
  return run('git', args, { env, mergeOutput: true })
}

function requireGit(args: string[], env = clean) {
  const result = git(args, env)
  assert.equal(result.code, 0, result.stdout)
  return chomp(result.stdout)
}

const createsShellRepo = /\bgit\b[^\n]*\b(?:init|clone)\b/
function bashHarnesses(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return bashHarnesses(path)
    return /^test-.*\.sh$/.test(entry.name) && createsShellRepo.test(readFileSync(path, 'utf8'))
      ? [path]
      : []
  })
}

const preload = '--preload ./scripts/kit/lib/hermetic-git-preload.ts'
const launch = 'bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install'

suite.test('helper exists at scripts/kit/lib/hermetic-git.ts', () => {
  assert.ok(statSync(join(scripts, 'lib/hermetic-git.ts')).isFile())
})
const discovered = bashHarnesses(scripts).sort()
suite.test('no Bash self-test creates Git fixtures', () => {
  assert.deepEqual(
    discovered,
    [],
    'Use the TypeScript hermetic Git helper for fixture repositories',
  )
})

let packageScripts: Readonly<Record<string, string>> = {}
suite.test('package.json has unambiguous scripts', () => {
  packageScripts = readPackageScripts(readFileSync(join(kitRoot, 'package.json'), 'utf8'))
})
const names = Object.keys(packageScripts)
suite.test(`discovered ${names.length} package scripts for launch audit`, () => {
  assert.ok(names.length > 0, 'no package scripts found')
})
for (const name of names) {
  suite.test(`${name} uses an allowed package launch`, () => {
    const issue = packageScriptIssue(name, packageScripts)
    assert.equal(issue, undefined, `${name}: ${issue}`)
  })
}

suite.test('package audit rejects a TypeScript self-test command without the preload', () => {
  const cases = {
    'test:bare': `${launch} ${preload} scripts/kit/nested/test-good.ts`,
    'test:run': `${launch} run ${preload} scripts/kit/nested/good.test.ts`,
    'test:missing': `${launch} run ${preload} scripts/kit/test-good.ts && ${launch} run scripts/kit/nested/bad.test.ts`,
    'test:wrong-preload': `${launch} --preload ./scripts/kit/lib/hermetic-git.ts scripts/kit/test-good.ts`,
    'test:coverage': `${launch} run scripts/kit/test-coverage.ts`,
    'test:coverage-preloaded': `${launch} run ${preload} scripts/kit/test-coverage.ts`,
  }
  for (const name of ['test:bare', 'test:run', 'test:coverage']) {
    assert.equal(packageScriptIssue(name, cases), undefined, name)
  }
  assert.match(
    packageScriptIssue('test:missing', cases) ?? '',
    /bad\.test\.ts must launch with --preload/,
  )
  assert.match(packageScriptIssue('test:wrong-preload', cases) ?? '', /noncanonical Bun launch/)
  assert.match(
    packageScriptIssue('test:coverage-preloaded', cases) ?? '',
    /must not preload hermetic Git/,
  )
})

const canonicalSelfTest = `${launch} run ${preload} scripts/kit/test-good.ts`
suite.test('package audit accepts CRLF and standard JSON whitespace between tokens', () => {
  const scripts = { 'test:fixture': canonicalSelfTest }
  const text = JSON.stringify({ scripts }, null, '\t').replaceAll('\n', '\r\n')
  assert.deepEqual(readPackageScripts(`${text}\r\n`), scripts)
})

suite.test('package audit rejects raw control characters inside manifest strings', () => {
  const scripts = { 'test:fixture': canonicalSelfTest }
  for (let code = 0; code <= 0x1f; code++) {
    const character = String.fromCharCode(code)
    const raw = `{"scripts":${JSON.stringify(scripts)},"description":"before${character}after"}`
    assert.throws(
      () => readPackageScripts(raw),
      /unparseable package\.json: unescaped control character in string/,
      `U+${code.toString(16).padStart(4, '0')}`,
    )
  }
  assert.deepEqual(
    readPackageScripts(JSON.stringify({ scripts, description: '\0\t\r\n' })),
    scripts,
  )
})

suite.test('package audit rejects the escaped duplicate scripts block by decoded name', () => {
  assert.throws(
    () =>
      readPackageScripts(
        String.raw`{"scr\u0069pts":{"test:unsafe":"${launch} run scripts/kit/test-good.ts"},"scripts":{"test:unsafe":"${canonicalSelfTest}"}}`,
      ),
    /ambiguous package\.json: duplicate decoded keys: "scripts"/,
  )
})

suite.test('package audit rejects escaped duplicate keys inside nested objects', () => {
  assert.throws(
    () => readPackageScripts(String.raw`{"scripts":{},"extra":[{"test\u003ax":1,"test:x":2}]}`),
    /ambiguous package\.json: duplicate decoded keys: "test:x"/,
  )
})

for (const [name, command] of Object.entries({
  'dot segment': `${launch} run scripts/./kit/test-good.ts`,
  'PWD path': `${launch} run "$PWD/scripts/kit/test-good.ts"`,
  'changed directory': 'cd scripts/kit && bun ./test-good.ts',
  'extensionless path': `${launch} run scripts/kit/test-good`,
  'unpreloaded .mts entrypoint': `${launch} run scripts/kit/test-good.mts`,
  'unpreloaded .cts entrypoint': `${launch} run scripts/kit/test-good.cts`,
  'command substitution': `${canonicalSelfTest} $(bun scripts/kit/test-good.ts)`,
  'backtick substitution': `\`bun scripts/kit/test-good.ts\` && ${canonicalSelfTest}`,
  eval: `eval 'bun scripts/kit/test-good.ts' && ${canonicalSelfTest}`,
})) {
  suite.test(`package audit rejects ${name}`, () => {
    const issue = packageScriptIssue('test:unsafe', { 'test:unsafe': command })
    assert.ok(issue, `accepted unsafe launch: ${command}`)
  })
}

function dispatchFixture(name: string, omitted: string[]) {
  const tree = join(tmp, name)
  const apps = [
    'example-api',
    'example-web',
    'mcp-example',
    'starter-api',
    'starter-web',
    'starter-web-shell',
  ]
  mkdirSync(join(tree, 'scripts/kit/lib'), { recursive: true })
  mkdirSync(join(tree, 'config/kit'), { recursive: true })
  copyLoader(kitRoot, tree)
  cpSync(join(kitRoot, 'config/kit/bunfig.gates.toml'), join(tree, 'config/kit/bunfig.gates.toml'))
  cpSync(join(kitRoot, 'scripts/kit/check_lib.ts'), join(tree, 'scripts/kit/check_lib.ts'))
  cpSync(
    join(kitRoot, 'scripts/kit/run-kit-app-task.ts'),
    join(tree, 'scripts/kit/run-kit-app-task.ts'),
  )
  for (const script of ['gen-openapi.ts', 'check-env-sync.ts']) {
    cpSync(join(scripts, script), join(tree, 'scripts/kit', script))
  }
  writeFileSync(
    join(tree, 'config/kit/zero-edit-zones.json'),
    JSON.stringify({
      version: 1,
      protected_prefixes: apps.map((app) => `apps/${app}/`),
      omittable_apps: apps,
    }),
  )
  writeFileSync(
    join(tree, 'package.json'),
    JSON.stringify({
      workspaces: ['apps/*'],
      scripts: {
        'build:kit': packageScripts['build:kit'],
        'smoke:mcp': packageScripts['smoke:mcp'],
        'openapi:check': packageScripts['openapi:check'],
        openapi: packageScripts.openapi,
        'env:check': packageScripts['env:check'],
      },
    }),
  )
  for (const app of apps) {
    const dir = join(tree, 'apps', app)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: `@kit/${app}`,
        scripts: { 'smoke:stdio': `printf 'smoke-probe:${app}\\n'` },
      }),
    )
  }
  const api = join(tree, 'apps/example-api')
  mkdirSync(join(api, 'src/lib'), { recursive: true })
  writeFileSync(
    join(api, 'src/app.ts'),
    `export const createApp = () => ({ getOpenAPI31Document: (info) => ({ ...info, paths: {} }) })\n`,
  )
  writeFileSync(
    join(api, 'src/lib/openapi.ts'),
    `export const openApiInfo = { openapi: '3.1.0', info: { title: 'Fixture', version: '1' } }\n`,
  )
  writeFileSync(
    join(api, 'src/env.schema.ts'),
    `export const WORKER_BINDINGS = ['DB']\nexport const WORKER_STRING_ENV_KEYS = ['DEMO_KEY']\n`,
  )
  writeFileSync(join(api, '.dev.vars.example'), 'DEMO_KEY=placeholder\n')
  writeFileSync(join(tree, '.env.example'), 'VITE_API_URL=https://example.invalid\n')
  mkdirSync(join(tree, 'docs/kit/openapi'), { recursive: true })
  writeFileSync(
    join(tree, 'docs/kit/openapi/example-api.json'),
    '{\n  "openapi": "3.1.0",\n  "info": {\n    "title": "Fixture",\n    "version": "1"\n  },\n  "paths": {}\n}\n',
  )
  const inTree = ['-C', tree]
  const commit = [
    ...inTree,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
  ]
  requireGit([...inTree, 'init', '-q'])
  requireGit([...inTree, 'add', '.'])
  requireGit([...commit, 'Kit'])
  if (omitted.length > 0) {
    declareOmission(tree, requireGit([...inTree, 'rev-parse', 'HEAD']), omitted)
    if (omitted.includes('example-api')) {
      const product = join(tree, 'apps/product-api')
      mkdirSync(product, { recursive: true })
      writeFileSync(join(product, 'package.json'), '{"name":"product-api"}\n')
      writeFileSync(join(tree, 'config/product/coverage-partitions.txt'), 'apps/product-api 2\n')
    }
    requireGit([...inTree, 'add', '-A'])
    requireGit([...commit, 'Product'])
  }

  const bin = join(tree, 'node_modules/.bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'turbo'), '#!/bin/sh\nprintf "turbo-probe:%s\\n" "$@"\n', { mode: 0o700 })
  return tree
}

function runDispatch(tree: string, task: string) {
  return run(process.execPath, ['--no-env-file', 'run', task], { cwd: tree, env: clean })
}

try {
  const mixed = dispatchFixture('dispatch-mixed', ['example-web', 'starter-api', 'mcp-example'])
  const kit = dispatchFixture('dispatch-kit', [])
  const smokeOnly = dispatchFixture('dispatch-smoke-only', [
    'example-api',
    'example-web',
    'starter-api',
    'starter-web',
    'starter-web-shell',
  ])
  suite.test('build:kit passes only carried build targets to Turbo', () => {
    const result = runDispatch(mixed, 'build:kit')
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'build:kit: skipped build for omitted Kit App example-web',
      'build:kit: skipped build for omitted Kit App starter-api',
      'turbo-probe:run',
      'turbo-probe:build',
      'turbo-probe:--filter=@kit/example-api',
      'turbo-probe:--filter=@kit/starter-web',
      'turbo-probe:--filter=@kit/starter-web-shell',
    ])
  })
  suite.test('build:kit never calls Turbo without a carried build target', () => {
    const result = runDispatch(smokeOnly, 'build:kit')
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.stdout.trim().split('\n'), [
      'build:kit: skipped build for omitted Kit App example-api',
      'build:kit: skipped build for omitted Kit App example-web',
      'build:kit: skipped build for omitted Kit App starter-api',
      'build:kit: skipped build for omitted Kit App starter-web',
      'build:kit: skipped build for omitted Kit App starter-web-shell',
      'build:kit: no carried Kit App build targets',
    ])
  })
  suite.test('smoke:mcp skips only a declared MCP omission', () => {
    const skipped = runDispatch(mixed, 'smoke:mcp')
    assert.equal(skipped.code, 0, skipped.stderr)
    assert.equal(
      skipped.stdout.trim(),
      'smoke:mcp: skipped stdio smoke for omitted Kit App mcp-example',
    )
    const launched = runDispatch(smokeOnly, 'smoke:mcp')
    assert.equal(launched.code, 0, launched.stderr)
    assert.match(launched.stdout, /smoke-probe:mcp-example/)
    assert.doesNotMatch(launched.stdout, /skipped|smoke-probe:(?!mcp-example)/)
  })
  suite.test('openapi:check validates the Kit snapshot and reports its omission in Product', () => {
    const carried = runDispatch(kit, 'openapi:check')
    assert.equal(carried.code, 0, carried.stderr)
    assert.equal(carried.stdout.trim(), 'gen-openapi: OK (snapshot matches the app)')
    writeFileSync(join(kit, 'docs/kit/openapi/example-api.json'), '{}\n')
    const stale = runDispatch(kit, 'openapi:check')
    assert.equal(stale.code, 1)
    assert.match(stale.stderr, /OpenAPI snapshot is stale/)

    const skipped = runDispatch(smokeOnly, 'openapi:check')
    assert.equal(skipped.code, 0, skipped.stderr)
    assert.equal(
      skipped.stdout.trim(),
      'openapi:check: skipped snapshot check for omitted Kit App example-api',
    )
    const write = runDispatch(smokeOnly, 'openapi')
    assert.equal(write.code, 1)
    assert.match(write.stderr, /cannot write snapshot for omitted Kit App example-api/)
  })
  suite.test('env:check skips only the omitted Worker contract and retains root checks', () => {
    const carried = runDispatch(kit, 'env:check')
    assert.equal(carried.code, 0, carried.stderr)
    assert.match(carried.stdout, /Worker string keys \(SSoT\): DEMO_KEY/)
    assert.doesNotMatch(carried.stdout, /skipped/)
    writeFileSync(join(kit, 'apps/example-api/.dev.vars.example'), 'DB=placeholder\n')
    const drift = runDispatch(kit, 'env:check')
    assert.equal(drift.code, 1)
    assert.match(drift.stderr, /DEMO_KEY is in env.schema but missing/)
    assert.match(drift.stderr, /DB is a binding/)

    const omitted = runDispatch(smokeOnly, 'env:check')
    assert.equal(omitted.code, 0, omitted.stderr)
    assert.deepEqual(
      omitted.stdout.split('\n').filter((line) => line.includes('skipped')),
      [
        'env:check: skipped Worker schema and .dev.vars.example checks for omitted Kit App example-api',
      ],
    )
    // Synthetic token shape; never a usable credential.
    writeFileSync(join(smokeOnly, '.env.example'), `DEMO_KEY=ghp_${'0'.repeat(36)}\n`)
    const rootDrift = runDispatch(smokeOnly, 'env:check')
    assert.equal(rootDrift.code, 1)
    assert.match(rootDrift.stderr, /VITE_API_URL missing from root \.env\.example/)
    assert.match(rootDrift.stderr, /possible real secret pattern: GitHub PAT in .*\.env\.example/)
  })

  function linkedWorktree(name: string) {
    const main = join(tmp, `${name}-main`)
    const worktree = join(tmp, `${name}-wt`)
    const fixture = join(tmp, `${name}-fixture`)
    requireGit(['init', '-q', main])
    const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
    requireGit(['-C', main, ...identity, 'commit', '--allow-empty', '-qm', 'sentinel'])
    requireGit(['-C', main, 'worktree', 'add', '-q', '-b', 'wt', worktree])
    const inherited = requireGit(['-C', worktree, 'rev-parse', '--absolute-git-dir'])
    const mainGit = requireGit(['-C', main, 'rev-parse', '--absolute-git-dir'])
    const object = requireGit(['-C', main, 'rev-parse', 'HEAD'])
    function sentinel() {
      return {
        config: readFileSync(join(mainGit, 'config'), 'utf8'),
        mainHead: readFileSync(join(mainGit, 'HEAD'), 'utf8'),
        worktreeHead: readFileSync(join(inherited, 'HEAD'), 'utf8'),
        refs: requireGit(['-C', main, 'for-each-ref', '--format=%(refname) %(objectname)']),
        objects: requireGit(['-C', main, 'count-objects', '-v']),
      }
    }
    return { main, worktree, fixture, identity, inherited, mainGit, object, sentinel }
  }

  suite.test('helper detaches a linked-worktree GIT_DIR: fixture created, caller untouched', () => {
    const { main, worktree, fixture, identity, inherited, mainGit, object, sentinel } =
      linkedWorktree('ts')
    const before = sentinel()
    const env = hermeticGitEnv({
      ...clean,
      GIT_DIR: inherited,
      GIT_WORK_TREE: worktree,
      GIT_COMMON_DIR: mainGit,
      GIT_INDEX_FILE: join(inherited, 'index'),
      GIT_OBJECT_DIRECTORY: join(mainGit, 'objects'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.bare',
      GIT_CONFIG_VALUE_0: 'true',
    })
    requireGit(['init', '-q', fixture], env)
    assert.equal(git(['-C', fixture, 'rev-parse', '--verify', 'HEAD'], env).code, 128)
    requireGit(['-C', fixture, 'config', 'user.email', 'kit@example.com'], env)
    requireGit(['-C', fixture, ...identity, 'commit', '--allow-empty', '-qm', 'fixture'], env)
    assert.equal(git(['-C', fixture, 'cat-file', '-t', object], env).code, 128)
    assert.deepEqual(sentinel(), before)
    assert.equal(requireGit(['-C', main, 'config', '--local', 'core.bare']), 'false')
    assert.equal(chomp(git(['-C', main, 'config', '--local', 'user.email']).stdout), '')
    assert.ok(statSync(join(fixture, '.git')).isDirectory())
  })

  suite.test('test-only preload makes implicit Git environments hermetic', () => {
    const { worktree, fixture, inherited, mainGit, object, sentinel } = linkedWorktree('implicit')
    const before = sentinel()
    const result = run(
      process.execPath,
      [
        '--no-env-file',
        `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
        '-e',
        `
          import ${JSON.stringify(join(scripts, 'lib/hermetic-git-preload.ts'))}
          import assert from 'node:assert/strict'
          import { spawnSync } from 'node:child_process'
          import { repo } from ${JSON.stringify(join(scripts, 'lib/quality-gate-fixture.ts'))}
          const [fixture, object] = process.argv.slice(-2)
          assert.equal(process.env.GIT_CONFIG_NOSYSTEM, '1')
          for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) {
            assert.equal(process.env[key], undefined, key)
          }
          repo(fixture, 'implicit-env')
          const git = (...args) => spawnSync('git', args, { cwd: fixture, encoding: 'utf8' })
          assert.equal(git('config', '--get', 'maintenance.auto').stdout.trim(), 'false')
          assert.equal(git('cat-file', '-t', object).status, 128)
        `,
        '--',
        fixture,
        object,
      ],
      {
        env: {
          ...clean,
          GIT_DIR: inherited,
          GIT_WORK_TREE: worktree,
          GIT_COMMON_DIR: mainGit,
          GIT_INDEX_FILE: join(inherited, 'index'),
          GIT_OBJECT_DIRECTORY: join(mainGit, 'objects'),
        },
        mergeOutput: true,
      },
    )
    assert.deepEqual(sentinel(), before)
    assert.equal(result.code, 0, result.stdout)
    assert.ok(statSync(join(fixture, '.git')).isDirectory())
  })

  suite.test('package preload isolates Git before any module in a self-test evaluates', () => {
    const { worktree, fixture, inherited, mainGit, object, sentinel } = linkedWorktree('preload')
    const fixtureScripts = join(fixture, 'scripts/kit')
    mkdirSync(fixtureScripts, { recursive: true })
    symlinkSync(join(scripts, 'lib'), join(fixtureScripts, 'lib'), 'dir')
    symlinkSync(join(kitRoot, 'config'), join(fixture, 'config'), 'dir')
    writeFileSync(
      join(fixtureScripts, 'early.ts'),
      `import { spawnSync } from 'node:child_process'
       import './lib/hermetic-git'
       const head = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' })
       // An unprotected process can resolve the caller repository's HEAD.
       console.log(head.status === 0 ? head.stdout.trim() : 'no caller HEAD')
       if (head.error) throw head.error`,
    )
    writeFileSync(
      join(fixtureScripts, 'test-early.ts'),
      "import './early'\nimport './lib/hermetic-git-preload'\n",
    )
    writeFileSync(
      join(fixture, 'package.json'),
      JSON.stringify({
        scripts: {
          'test:control': 'bun --no-env-file --no-install run scripts/kit/test-early.ts',
          'test:bare': `${launch} ${preload} scripts/kit/test-early.ts`,
          'test:run': `${launch} run ${preload} scripts/kit/test-early.ts`,
        },
      }),
    )
    const before = sentinel()
    const options = {
      cwd: fixture,
      env: {
        ...clean,
        GIT_DIR: inherited,
        GIT_WORK_TREE: worktree,
        GIT_COMMON_DIR: mainGit,
        GIT_INDEX_FILE: join(inherited, 'index'),
        GIT_OBJECT_DIRECTORY: join(mainGit, 'objects'),
      },
    }
    for (const [name, expected] of [
      ['test:control', object],
      ['test:bare', 'no caller HEAD'],
      ['test:run', 'no caller HEAD'],
    ]) {
      const result = run(process.execPath, ['--no-env-file', 'run', name], options)
      assert.equal(result.code, 0, result.stderr)
      assert.equal(chomp(result.stdout), expected, name)
      assert.deepEqual(sentinel(), before)
    }
  })

  const configRuntime = tempDir('hermetic-git-runtime.')
  const contents = '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n'
  const env: NodeJS.ProcessEnv = { ...clean, XDG_RUNTIME_DIR: configRuntime }
  try {
    suite.test(
      'private config is complete, exclusive and leaves the caller umask untouched',
      () => {
        const previousUmask = process.umask(0o222)
        try {
          const first = hermeticGitEnv(env).GIT_CONFIG_GLOBAL
          const second = hermeticGitEnv(env).GIT_CONFIG_GLOBAL
          assert.ok(first && second)
          assert.notEqual(dirname(first), dirname(second))
          assert.equal(process.umask(), 0o222)
          for (const config of [first, second]) {
            assert.equal(dirname(dirname(config)), configRuntime)
            assert.equal(readFileSync(config, 'utf8'), contents)
            assert.equal(statSync(config).mode & 0o777, 0o600)
            assert.equal(statSync(dirname(config)).mode & 0o777, 0o700)
          }
        } finally {
          process.umask(previousUmask)
        }
      },
    )
    suite.test('Git ignores planted legacy and predictable config paths', () => {
      const injected = '[init]\n\tdefaultBranch = injected\n[kit-test]\n\tpoison = read\n'
      const target = join(configRuntime, 'config')
      writeFileSync(target, injected)
      for (const name of [
        'kit-hermetic-git-306.config',
        'kit-hermetic-git-282.config',
        'kit-hermetic-git.config',
      ]) {
        symlinkSync(target, join(configRuntime, name))
      }
      const isolated = hermeticGitEnv({ ...env, GIT_CONFIG_GLOBAL: target })
      const repo = join(tmp, 'unpoisoned')
      const control = join(tmp, 'control')
      requireGit(['init', '-q', control])
      requireGit(['init', '-q', repo], isolated)
      assert.equal(git(['-C', repo, 'config', '--get', 'kit-test.poison'], isolated).code, 1)
      const branch = ['symbolic-ref', '--short', 'HEAD']
      assert.equal(
        requireGit(['-C', repo, ...branch], isolated),
        requireGit(['-C', control, ...branch]),
      )
      assert.equal(readFileSync(target, 'utf8'), injected)
    })
    suite.test('sourcing fails when a private config cannot be created', () => {
      const notADirectory = join(configRuntime, 'not-a-folder')
      writeFileSync(notADirectory, '')
      assert.throws(
        () => hermeticGitEnv({ ...env, XDG_RUNTIME_DIR: notADirectory }),
        /hermetic-git: cannot create private config/,
      )
    })
  } finally {
    rmSync(configRuntime, { recursive: true, force: true })
  }

  suite.test('GIT_TRACE shows 0 detached maintenance runs under hermetic-git', () => {
    const traced = { ...hermeticGitEnv(clean), GIT_TRACE: '1' }
    const repo = join(tmp, 'repo')
    const bare = `${repo}.bare`
    let trace = ''
    for (const args of [
      ['init', '-q', repo],
      ['-C', repo, 'config', 'user.email', 'kit@example.com'],
      ['-C', repo, 'config', 'user.name', 'kit'],
      ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init'],
      ['clone', '-q', '--bare', repo, bare],
      ['-C', repo, 'push', '-q', bare, 'HEAD:main'],
      ['-C', repo, 'fetch', '-q', bare],
    ]) {
      const result = git(args, traced)
      assert.equal(result.code, 0, result.stdout)
      trace += result.stdout
    }
    assert.ok(trace.length > 0, 'GIT_TRACE is empty')
    assert.doesNotMatch(trace, /run --auto --quiet --detach/)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
