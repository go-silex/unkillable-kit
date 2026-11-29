import './lib/hermetic-git'

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const scripts = join(kitRoot, 'scripts/kit')
const bashHelper = join(scripts, 'lib/hermetic-git.sh')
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
const createsTsRepo =
  /(?:\b(?:git|requireGit)\s*\(|['"]git['"]\s*,\s*\[?)[^;)]*?['"](?:init|clone)['"]/
const ts = new Bun.Transpiler({ loader: 'ts' })
// Check runtime dependencies in ESM evaluation order, not textual import lookalikes.
const staticImports = (source: string) =>
  ts.scanImports(source.replace(/^#![^\n]*/, '')).filter(({ kind }) => kind === 'import-statement')

function unprotectedTsModules(
  source: string,
  loadFixture: (name: string) => string,
): string[] | undefined {
  const imports = staticImports(source)
  const fixtures = imports.flatMap(({ path }) => {
    const match = /^\.\/lib\/([\w-]+)(?:\.ts)?$/.exec(path)
    if (!match || match[1] === 'hermetic-git') return []
    const text = loadFixture(match[1])
    return createsTsRepo.test(text) ? [{ path, text }] : []
  })
  if (!(createsTsRepo.test(source) || fixtures.length)) return undefined
  const unprotected = []
  if (!/^\.\/lib\/hermetic-git(?:\.ts)?$/.test(imports[0]?.path ?? '')) {
    unprotected.push('suite')
  }
  for (const { path, text } of fixtures) {
    if (!/^\.\/hermetic-git(?:\.ts)?$/.test(staticImports(text)[0]?.path ?? '')) {
      unprotected.push(path)
    }
  }
  return unprotected
}

function inspectHarness(path: string, shell: boolean): { path: string; unprotected: string[] }[] {
  const source = readFileSync(path, 'utf8')
  if (shell) {
    return createsShellRepo.test(source)
      ? [{ path, unprotected: /lib\/hermetic-git\.sh/.test(source) ? [] : ['suite'] }]
      : []
  }
  const unprotected = unprotectedTsModules(source, (name) =>
    readFileSync(join(scripts, 'lib', `${name}.ts`), 'utf8'),
  )
  return unprotected ? [{ path, unprotected }] : []
}

function harnesses(directory: string): { path: string; unprotected: string[] }[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return harnesses(path)
    const shell = entry.name.endsWith('.sh')
    if (!shell && directory !== scripts) return []
    if (!/^test-.*\.(?:sh|ts)$/.test(entry.name)) return []
    return inspectHarness(path, shell)
  })
}

suite.test('helper exists at scripts/kit/lib/hermetic-git.ts', () => {
  assert.ok(statSync(join(scripts, 'lib/hermetic-git.ts')).isFile())
})
const discovered = harnesses(scripts).sort((a, b) => a.path.localeCompare(b.path))
suite.test(`discovered ${discovered.length} harness(es) that create git repos`, () => {
  assert.ok(discovered.length > 0, 'discovery found zero harnesses')
})
for (const { path, unprotected } of discovered) {
  const name = basename(path)
  const shell = name.endsWith('.sh')
  suite.test(`${name} ${shell ? 'sources hermetic-git.sh' : 'uses hermetic-git.ts'}`, () => {
    assert.deepEqual(
      unprotected,
      [],
      `${name}: ${shell ? 'source hermetic-git.sh' : 'import hermetic-git.ts first'} (${unprotected.join(', ')})`,
    )
  })
}

suite.test('audit rejects a fixture imported before the Git helper', () => {
  const fixture = `import { spawnSync } from 'node:child_process'
    spawnSync('git', ['rev-parse', 'HEAD'])
    spawnSync('git', ['init'])`
  const loadFixture = () => fixture
  const helper = "import './lib/hermetic-git'"
  const early = "import './lib/early-fixture'"
  assert.deepEqual(unprotectedTsModules(`${early}\n${helper}`, loadFixture), [
    'suite',
    './lib/early-fixture',
  ])
  assert.deepEqual(unprotectedTsModules(`${helper}\n${early}`, loadFixture), [
    './lib/early-fixture',
  ])
  assert.deepEqual(
    unprotectedTsModules(`${helper}\n${early}`, () => `import './hermetic-git'\n${fixture}`),
    [],
  )
})

suite.test('audit discovers multiline Git initializers without the helper', () => {
  const fixture = `spawnSync(
    'git',
    [
      'init',
      '-q',
    ],
  )`
  assert.deepEqual(
    unprotectedTsModules(fixture, () => ''),
    ['suite'],
  )
})

try {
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

  suite.test('fixture library import makes implicit Git environments hermetic', () => {
    const { worktree, fixture, inherited, mainGit, object, sentinel } = linkedWorktree('implicit')
    const before = sentinel()
    const result = run(
      process.execPath,
      [
        '--no-env-file',
        `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
        '-e',
        `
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

  suite.test('Bash helper detaches an exported linked-worktree GIT_DIR', () => {
    const { worktree, fixture, identity, inherited, object, sentinel } = linkedWorktree('bash')
    const before = sentinel()
    const result = run(
      'bash',
      [
        '-euc',
        `
          source "$1"; shift
          fixture="$1"; object="$2"; shift 2
          git init -q "$fixture"
          git -C "$fixture" config user.email bash-fixture@example.invalid
          git -C "$fixture" "$@" commit --allow-empty -qm 'Bash fixture'
          if git -C "$fixture" cat-file -e "$object"; then exit 1; fi
        `,
        'hermetic-git-fixture',
        bashHelper,
        fixture,
        object,
        ...identity,
      ],
      {
        cwd: worktree,
        env: { ...clean, XDG_RUNTIME_DIR: tmp, GIT_DIR: inherited },
        mergeOutput: true,
      },
    )
    assert.deepEqual(sentinel(), before)
    assert.equal(result.code, 0, result.stdout)
    assert.ok(statSync(join(fixture, '.git')).isDirectory())
  })

  suite.test('Bash helper publishes a complete 0600 config without changing umask', () => {
    const runtime = tempDir('hermetic-git-bash-config.')
    try {
      const result = run(
        'bash',
        [
          '-euc',
          'umask 0222; source "$1"; umask; printf "%s\\n" "$GIT_CONFIG_GLOBAL"',
          'fixture',
          bashHelper,
        ],
        {
          env: { ...clean, GIT_CONFIG_GLOBAL: undefined, XDG_RUNTIME_DIR: runtime },
          mergeOutput: true,
        },
      )
      assert.equal(result.code, 0, result.stdout)
      const [umask, config] = chomp(result.stdout).split('\n')
      assert.equal(umask, '0222')
      assert.equal(dirname(config), runtime)
      assert.deepEqual(readdirSync(runtime), [basename(config)])
      assert.equal(
        readFileSync(config, 'utf8'),
        '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n',
      )
      assert.equal(statSync(config).mode & 0o777, 0o600)
    } finally {
      rmSync(runtime, { recursive: true, force: true })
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

  suite.test('GIT_TRACE shows 0 detached maintenance runs under the Bash helper', () => {
    const result = run(
      'bash',
      [
        '-euc',
        `
          source "$1"
          export GIT_TRACE=1
          repo="$2"
          git init -q "$repo"
          git -C "$repo" config user.email kit@example.com
          git -C "$repo" config user.name kit
          git -C "$repo" commit --allow-empty -q -m init
          git clone -q --bare "$repo" "$repo.bare"
          git -C "$repo" push -q "$repo.bare" HEAD:main
          git -C "$repo" fetch -q "$repo.bare"
        `,
        'fixture',
        bashHelper,
        join(tmp, 'bash-trace'),
      ],
      { env: { ...clean, XDG_RUNTIME_DIR: tmp }, mergeOutput: true },
    )
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /trace: built-in: git push/)
    assert.doesNotMatch(result.stdout, /run --auto --quiet --detach/)
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
suite.finish()
