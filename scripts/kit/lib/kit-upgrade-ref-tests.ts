import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type CommandResult, passed, refused, write } from './kit-upgrade-test-fixture'
import type { SelfTestSuite } from './self-test'

const inherit = 'config/product/inheritance.json'
const upstream = 'refs/remotes/upstream/main'

type Harness = {
  // Each fixture call moves these, so read them after it.
  paths: () => { dir: string; seed: string; product: string; remote: string }
  advance: () => void
  fetch: () => void
  fixture: (name: string) => void
  git: (cwd: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => CommandResult
  initProduct: () => void
  pg: (...args: string[]) => string
  push: (...args: string[]) => void
  sg: (...args: string[]) => string
  snapshot: () => { status: string }
  upgrade: (args?: string[], extra?: NodeJS.ProcessEnv) => CommandResult
  wrappedGit: (body: string) => NodeJS.ProcessEnv
}

export function registerRefTests(suite: SelfTestSuite, harness: Harness) {
  const { paths, advance, fetch, fixture, git, initProduct, pg, push, sg, snapshot } = harness
  const { upgrade, wrappedGit } = harness
  suite.test('invalid argument reports the supported upgrade command', () => {
    fixture('usage')
    const state = snapshot()
    for (const args of [
      ['--unknown'],
      ['--check', '--check'],
      ['--ref'],
      ['--ref', ''],
      ['--ref', '--check'],
      ['--ref', '--upload-pack=touch pwned'],
      ['--ref', 'v1', '--ref', 'v2'],
      ['--app-mode-verified-for', 'main'],
      ['--app-mode-verified-for', 'a'.repeat(40), '--ref', 'v1'],
      ['--check', '--app-mode-verified-for', 'a'.repeat(40)],
    ])
      assert.equal(
        refused(upgrade(args), undefined, 2),
        'usage: bun run kit-upgrade [--check] [--ref <tag|commit>] | --app-mode-verified-for <full-commit>\n',
      )
    assert.deepEqual(snapshot(), state)
  })
  const releaseTag = 'unkillable-kit/v0.22.0'
  // A release followed by a newer main, with the tag object distinct from its commit.
  function releaseFixture(name: string) {
    fixture(name)
    const { seed } = paths()
    advance()
    const release = sg('rev-parse', 'HEAD')
    sg('tag', '-am', 'release', releaseTag)
    write(seed, 'later', 'unreleased\n')
    sg('add', 'later')
    sg('commit', '-qm', 'unreleased')
    push('--tags', 'main')
    return release
  }
  suite.test('--ref merges and pins a release tag or full commit behind upstream/main', () => {
    for (const kind of ['tag', 'commit']) {
      const release = releaseFixture(`ref-${kind}`)
      const { dir, seed, product } = paths()
      const ref = kind === 'tag' ? releaseTag : release
      fetch()
      const cached = pg('rev-parse', upstream)
      write(seed, 'newest', 'not fetched\n')
      sg('add', 'newest')
      sg('commit', '-qm', 'newest')
      push()
      // A branch of the same name must not win over the tag.
      if (kind === 'tag') pg('branch', releaseTag, 'HEAD')
      passed(upgrade(['--ref', ref]))
      assert.equal(pg('rev-parse', upstream), cached)
      assert.equal(pg('rev-parse', 'HEAD^2'), release)
      assert.equal(JSON.parse(pg('show', `HEAD:${inherit}`)).upstreamCommit, release)
      assert.equal(pg('log', '-1', '--format=%s'), `chore(kit): merge Kit ${release.slice(0, 12)}`)
      assert.equal(existsSync(join(product, 'later')), false)
      assert.equal(snapshot().status, '')
      assert.equal(
        readFileSync(join(dir, 'bun.log'), 'utf8'),
        'install --frozen-lockfile --minimum-release-age 0\nrun lock-ranges:check\nrun zero-edit\n',
      )
      assert.ok(
        passed(upgrade(['--ref', ref]))
          .split('\n')
          .includes(`already up to date with ${ref}`),
      )
      passed(upgrade())
      assert.equal(pg('rev-parse', 'HEAD^2'), sg('rev-parse', 'HEAD'))
    }
  })
  suite.test('--check --ref reports the release range without fetching or writing', () => {
    const release = releaseFixture('ref-check')
    const { seed } = paths()
    refused(upgrade(['--check', '--ref', releaseTag]), /neither a local tag/, 1)
    fetch()
    write(seed, 'newest', 'not fetched\n')
    sg('add', 'newest')
    sg('commit', '-qm', 'newest')
    push()
    const state = snapshot()
    for (const args of [
      ['--check', '--ref', releaseTag],
      ['--ref', releaseTag, '--check'],
    ]) {
      const lines = passed(upgrade(args)).split('\n')
      for (const line of [
        'Pending commits: 1',
        `Kit releases in range (oldest first): ${releaseTag}`,
        `Kit CHANGELOG at the cached tip: git show ${release}:CHANGELOG.md`,
        `upgrade pending against the locally cached ${releaseTag} (fetch separately to refresh)`,
      ])
        assert.ok(lines.includes(line), line)
    }
    assert.deepEqual(snapshot(), state)
  })
  suite.test('in a partial clone only an accepted --ref upgrade fetches objects', () => {
    const release = releaseFixture('ref-partial')
    const { seed, product, remote } = paths()
    passed(git(remote, ['config', 'uploadpack.allowFilter', 'true']))
    push(`${sg('rev-parse', `${release}^`)}:refs/heads/base`)
    // The cached tip gets a manifest blob that plain --check reads and the clone lacks.
    write(seed, 'package.json', `${readFileSync(join(seed, 'package.json'), 'utf8')}\n`)
    sg('commit', '-qam', 'manifest')
    push()
    rmSync(product, { recursive: true })
    sg('clone', '-q', '--filter=blob:none', '--branch', 'base', `file://${remote}`, product)
    initProduct()
    sg('commit', '-qm', 'newest', '--allow-empty')
    push()
    const unfetched = sg('rev-parse', 'HEAD')
    const cached = (object: string) =>
      git(product, ['cat-file', '-e', object], { env: { GIT_NO_LAZY_FETCH: '1' } }).code === 0
    assert.equal(cached(`${release}:change`), false)
    assert.equal(cached(`${upstream}:package.json`), false)
    const state = snapshot()
    // Git before 2.45 ignores GIT_NO_LAZY_FETCH.
    const olderGit = wrappedGit('delete process.env.GIT_NO_LAZY_FETCH')
    for (const env of [{}, olderGit]) {
      refused(upgrade(['--check'], env), /cannot compare package\.json/, 1)
      assert.deepEqual(snapshot(), state)
      passed(upgrade(['--check', '--ref', releaseTag], env))
      assert.deepEqual(snapshot(), state)
      for (const args of [['--check'], []]) {
        const result = upgrade([...args, '--ref', unfetched], env)
        refused(result, /does not resolve to a local commit/, 1)
        assert.deepEqual(snapshot(), state)
      }
    }
    passed(upgrade(['--ref', releaseTag]))
    assert.equal(cached(`${release}:change`), true)
    assert.equal(pg('rev-parse', 'HEAD^2'), release)
    assert.equal(snapshot().status, '')
  })
  suite.test('--ref refuses anything but a commit reachable from upstream/main', () => {
    const release = releaseFixture('ref-refused')
    const { dir, product } = paths()
    sg('checkout', '-qb', 'outside')
    sg('commit', '-qm', 'outside', '--allow-empty')
    const outside = sg('rev-parse', 'HEAD')
    sg('tag', 'outside-tag')
    sg('tag', 'blob-tag', sg('rev-parse', 'HEAD:package.json'))
    push('--tags', 'outside')
    pg('fetch', '-q', '--tags', 'upstream')
    // The remote moves on: a fetch would now update upstream/main and bring in a new tag.
    sg('checkout', '-q', 'main')
    sg('commit', '-qm', 'newest', '--allow-empty')
    sg('tag', 'unfetched-tag')
    push('--tags', 'main')
    const fetchHead = join(product, '.git/FETCH_HEAD')
    const cases = [
      ['outside-tag', /outside-tag is not reachable from the cached upstream\/main/],
      [outside, /is not reachable from the cached upstream\/main/],
      ['unfetched-tag', /neither a local tag nor a full commit ID; .*git fetch upstream/],
      [sg('rev-parse', 'HEAD'), /does not resolve to a local commit/],
      ['blob-tag', /blob-tag does not resolve to a local commit/],
      ['0'.repeat(39).concat('1'), /does not resolve to a local commit/],
      ['missing', /neither a local tag nor a full commit ID/],
      ['main', /neither a local tag nor a full commit ID/],
      [release.slice(0, 12), /neither a local tag nor a full commit ID/],
      [`${releaseTag}~1`, /neither a local tag nor a full commit ID/],
      ['../remotes/upstream/main', /neither a local tag nor a full commit ID/],
    ] as const
    for (const present of [true, false]) {
      if (!present) rmSync(fetchHead)
      assert.equal(existsSync(fetchHead), present)
      const state = snapshot()
      for (const [ref, notice] of cases) {
        for (const args of [['--check'], []]) {
          refused(upgrade([...args, '--ref', ref]), notice, 1)
          assert.deepEqual(snapshot(), state)
          assert.equal(existsSync(join(product, '.git/MERGE_HEAD')), false)
        }
      }
    }
    assert.equal(existsSync(join(dir, 'bun.log')), false)
  })
}
