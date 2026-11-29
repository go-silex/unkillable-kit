import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const root = resolve(import.meta.dirname, '../..')
const scripts = join(root, 'scripts/kit')
const suite = createSuite('hermetic-git')

// The recurrence guard must remain safe even when the helper under test fails to scrub a hook's env.
const clean: NodeJS.ProcessEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

function git(args: string[], env = clean) {
  return run('git', args, { env, mergeOutput: true })
}

function requireGit(args: string[], env = clean) {
  const result = git(args, env)
  assert.equal(result.code, 0, result.stdout)
  return chomp(result.stdout)
}

function harnesses(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return harnesses(path)
    if (entry.name.endsWith('.ts') && directory !== scripts) return []
    if (!/^test-.*\.(?:sh|ts)$/.test(entry.name)) return []
    return /\b(?:git|requireGit)\b[^\n]*\b(?:init|clone)\b/.test(readFileSync(path, 'utf8'))
      ? [path]
      : []
  })
}

suite.test('helper exists at scripts/kit/lib/hermetic-git.ts', () => {
  assert.ok(statSync(join(scripts, 'lib/hermetic-git.ts')).isFile())
})
const discovered = harnesses(scripts).sort()
suite.test(`discovered ${discovered.length} harness(es) that create git repos`, () => {
  assert.ok(discovered.length > 0, 'discovery found zero harnesses')
})
for (const harness of discovered) {
  const name = basename(harness)
  if (name === 'test-hermetic-git.ts') continue
  const shell = name.endsWith('.sh')
  suite.test(`${name} ${shell ? 'sources hermetic-git.sh' : 'uses hermetic-git.ts'}`, () => {
    assert.match(
      readFileSync(harness, 'utf8'),
      shell ? /lib\/hermetic-git\.sh/ : /from ['"]\.\/lib\/hermetic-git(?:\.ts)?['"]/,
    )
  })
}

const tmp = tempDir('hermetic-git.')
try {
  suite.test('helper detaches a linked-worktree GIT_DIR: fixture created, caller untouched', () => {
    const main = join(tmp, 'main')
    const worktree = join(tmp, 'wt')
    const fixture = join(tmp, 'fixture')
    requireGit(['init', '-q', main])
    const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
    requireGit(['-C', main, ...identity, 'commit', '--allow-empty', '-qm', 'sentinel'])
    requireGit(['-C', main, 'worktree', 'add', '-q', '-b', 'wt', worktree])
    const inherited = requireGit(['-C', worktree, 'rev-parse', '--absolute-git-dir'])
    const mainGit = requireGit(['-C', main, 'rev-parse', '--absolute-git-dir'])
    function sentinel() {
      return {
        config: readFileSync(join(mainGit, 'config'), 'utf8'),
        mainHead: readFileSync(join(mainGit, 'HEAD'), 'utf8'),
        worktreeHead: readFileSync(join(inherited, 'HEAD'), 'utf8'),
        refs: requireGit(['-C', main, 'for-each-ref', '--format=%(refname) %(objectname)']),
        objects: requireGit(['-C', main, 'count-objects', '-v']),
      }
    }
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
    requireGit(['-C', fixture, 'config', 'user.email', 'kit@example.com'], env)
    requireGit(['-C', fixture, ...identity, 'commit', '--allow-empty', '-qm', 'fixture'], env)
    assert.deepEqual(sentinel(), before)
    assert.equal(requireGit(['-C', main, 'config', '--local', 'core.bare']), 'false')
    assert.equal(chomp(git(['-C', main, 'config', '--local', 'user.email']).stdout), '')
    assert.ok(statSync(join(fixture, '.git')).isDirectory())
  })

  const shared = tempDir('hermetic-git-shared.')
  const stubs = tempDir('hermetic-git-stubs.')
  const configName = 'kit-hermetic-git-306.config'
  const config = join(shared, configName)
  const contents = '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n'
  const env: NodeJS.ProcessEnv = { ...clean, XDG_RUNTIME_DIR: shared }
  delete env.GIT_CONFIG_GLOBAL
  try {
    suite.test(
      'first sourcing creates the shared config whole and private, caller umask untouched',
      () => {
        const previousUmask = process.umask(0o222)
        try {
          hermeticGitEnv(env)
          assert.equal(process.umask(), 0o222)
          assert.deepEqual(readdirSync(shared), [configName])
          assert.equal(readFileSync(config, 'utf8'), contents)
          assert.equal(statSync(config).mode & 0o777, 0o600)
        } finally {
          process.umask(previousUmask)
        }
      },
    )
    suite.test('a later sourcing keeps the shared config it finds', () => {
      writeFileSync(config, '[kept]\n')
      hermeticGitEnv(env)
      assert.equal(readFileSync(config, 'utf8'), '[kept]\n')
    })
    suite.test('a folder that refuses hard links still gets the shared config whole', () => {
      rmSync(config, { force: true })
      const call = join(stubs, 'called-ln')
      writeFileSync(join(stubs, 'ln'), '#!/bin/sh\n: > "$KIT_TEST_LN_CALL"\nexit 1\n', {
        mode: 0o755,
      })
      hermeticGitEnv({ ...env, PATH: `${stubs}:${env.PATH}`, KIT_TEST_LN_CALL: call })
      assert.ok(existsSync(call), 'hard-link failure was not exercised')
      assert.deepEqual(readdirSync(shared), [configName])
      assert.equal(readFileSync(config, 'utf8'), contents)
    })
    suite.test('sourcing fails when the shared config cannot be created', () => {
      rmSync(config, { force: true })
      const notADirectory = join(shared, 'not-a-folder')
      writeFileSync(notADirectory, '')
      assert.throws(
        () => hermeticGitEnv({ ...env, XDG_RUNTIME_DIR: notADirectory }),
        /hermetic-git: cannot create/,
      )
    })
  } finally {
    rmSync(shared, { recursive: true, force: true })
    rmSync(stubs, { recursive: true, force: true })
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
suite.finish()
