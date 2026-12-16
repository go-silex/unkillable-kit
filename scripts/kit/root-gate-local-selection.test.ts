import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { localGitHubFixture } from './lib/local-github-fixture'
import { testInFlightGitDestination } from './lib/local-process-fixture'
import { localCoverageSelection } from './root-gate-local-selection'

const temp = mkdtempSync(join(tmpdir(), 'local-selection-'))
const root = join(temp, 'repo')
const remote = join(temp, 'remote.git')
mkdirSync(root)
const git = (...args: string[]) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
function put(path: string, value: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), value)
}
function advertise(branch: string, sha: string, track = true) {
  git('--git-dir', remote, 'fetch', '-q', root, sha)
  git('--git-dir', remote, 'update-ref', `refs/heads/${branch}`, sha)
  if (track) git('update-ref', `refs/remotes/origin/${branch}`, sha)
  else git('update-ref', '-d', `refs/remotes/origin/${branch}`)
}
const zeros = '0'.repeat(40)
const head = () => git('rev-parse', 'HEAD')
const record = (destination = 'refs/heads/feature', local = head(), old = zeros) =>
  `refs/heads/feature ${local} ${destination} ${old}`
const github = 'https://github.com/fixture/product.git'
const select = (updates = record(), apps = ['apps/product'], destination?: string | null) =>
  localCoverageSelection(root, 'origin', updates, apps, () =>
    destination === undefined
      ? execFileSync('git', ['remote', 'get-url', '--push', 'origin'], {
          cwd: root,
          encoding: 'utf8',
        }).replace(/\n$/, '')
      : destination,
  )
try {
  git('init', '-q')
  git('init', '-q', '--bare', remote)
  git('remote', 'add', 'origin', remote)
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  put(
    'config/kit/zero-edit-zones.json',
    JSON.stringify({
      protected_prefixes: ['apps/example/'],
      omittable_apps: [],
      exceptions_file: 'config/product/zero-edit-exceptions.json',
    }),
  )
  put('config/product/zero-edit-exceptions.json', JSON.stringify({ version: 1, exceptions: [] }))
  put('config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'a'.repeat(40) }))
  put('apps/product/package.json', '{}')
  git('add', '.')
  git('commit', '-qm', 'base')
  const base = head()
  advertise('main', base)
  advertise('deploy/main', base, false)
  const fixtureEnv = localGitHubFixture(join(temp, 'bin'), remote)
  const previousEnv = Object.fromEntries(
    Object.keys(fixtureEnv).map((key) => [key, process.env[key]]),
  )
  const previousGhHost = process.env.GH_HOST
  const previousGhToken = process.env.GH_ENTERPRISE_TOKEN
  Object.assign(process.env, fixtureEnv, {
    GH_HOST: 'ghe.example.test',
    GH_ENTERPRISE_TOKEN: 'test-token',
  })
  assert.deepEqual(select(), { narrow: false, reason: 'empty committed push diff' })
  put('apps/product/source.ts', 'product')
  assert.equal(select().narrow, false)
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'product')
  const product = head()
  put('apps/product/untracked.ts', 'untracked Product file')
  assert.deepEqual(select(), { narrow: false, reason: 'dirty or untracked working tree' })
  put('packages/core/untracked.ts', 'untracked Kit file')
  assert.equal(select().narrow, false)
  rmSync(join(root, 'packages/core/untracked.ts'))
  rmSync(join(root, 'apps/product/untracked.ts'))
  assert.deepEqual(select(), { narrow: true })
  assert.equal(select(undefined, undefined, null).narrow, false)
  assert.equal(select(undefined, undefined, 'https://github.com/fork/product.git').narrow, false)
  testInFlightGitDestination(root, remote, temp)
  process.env.FIXTURE_URL = 'git@github.com:fixture/product.git'
  assert.deepEqual(select(), { narrow: true })
  delete process.env.FIXTURE_URL
  const validRepo = process.env.FIXTURE_REPO_JSON!
  process.env.FIXTURE_REPO_JSON = JSON.stringify({ ...JSON.parse(validRepo), fork: true })
  assert.deepEqual(select(), {
    narrow: false,
    reason: 'fork repository or unproven non-fork target',
  })
  process.env.FIXTURE_REPO_JSON = JSON.stringify({
    ...JSON.parse(validRepo),
    html_url: 'https://other.invalid',
  })
  assert.equal(select().narrow, false)
  process.env.FIXTURE_REPO_JSON = validRepo
  process.env.FIXTURE_REJECT_GH = '1'
  assert.equal(select().narrow, false)
  delete process.env.FIXTURE_REJECT_GH
  process.env.FIXTURE_GITHUB = '0'
  assert.deepEqual(select(), {
    narrow: false,
    reason: 'fork repository or unproven non-fork target',
  })
  process.env.FIXTURE_GITHUB = '1'
  put('apps/product/source.ts', 'modified Product file')
  assert.deepEqual(select(), { narrow: false, reason: 'dirty or untracked working tree' })
  git('checkout', '--', 'apps/product/source.ts')
  const originalBranch = git('symbolic-ref', '--short', 'HEAD')
  git('switch', '-qc', 'scratch-manifest')
  put('apps/scratch/file.ts', 'committed')
  git('add', 'apps/scratch/file.ts')
  git('commit', '-qm', 'scratch file without manifest')
  put('apps/scratch/package.json', '{}')
  assert.deepEqual(select(), { narrow: false, reason: 'dirty or untracked working tree' })
  writeFileSync(join(root, '.git/info/exclude'), 'apps/scratch/package.json\n')
  assert.deepEqual(select(record(), ['apps/product', 'apps/scratch']), {
    narrow: false,
    reason: 'Product Apps differ from HEAD',
  })
  rmSync(join(root, 'apps/scratch/package.json'))
  put('apps/product/source.ts', 'staged Product change')
  git('add', 'apps/product/source.ts')
  assert.deepEqual(select(), { narrow: false, reason: 'dirty or untracked working tree' })
  git('commit', '-qm', 'staged Product change')
  git('switch', '-q', originalBranch)
  git('update-index', '--skip-worktree', 'apps/product/source.ts')
  put('apps/product/source.ts', 'hidden edit')
  assert.deepEqual(select(), { narrow: false, reason: 'hidden index modification' })
  git('update-index', '--no-skip-worktree', 'apps/product/source.ts')
  git('checkout', '--', 'apps/product/source.ts')
  git('update-index', '--assume-unchanged', 'apps/product/source.ts')
  assert.deepEqual(select(), { narrow: false, reason: 'hidden index modification' })
  git('update-index', '--no-assume-unchanged', 'apps/product/source.ts')
  for (const ref of ['refs/heads/main', 'refs/heads/staging', 'refs/tags/v1'])
    assert.deepEqual(select(record(ref)), {
      narrow: false,
      reason: 'direct trunk or non-branch push',
    })
  assert.deepEqual(select(''), { narrow: false, reason: 'missing push updates' })
  assert.equal(select(`${record()} extra`).narrow, false)
  assert.equal(select(`(delete) ${zeros} refs/heads/feature ${base}`).narrow, false)
  assert.equal(select(record('refs/heads/feature', 'b'.repeat(40))).narrow, false)
  for (const path of [
    'package.json',
    'bun.lock',
    'packages/core/file',
    'config/product/omitted-kit-apps.json',
    'config/product/inheritance.json',
    'config/product/zero-edit-exceptions.json',
  ]) {
    put(path, '{}')
    assert.equal(select().narrow, false, path)
    if (
      path === 'config/product/inheritance.json' ||
      path === 'config/product/zero-edit-exceptions.json'
    )
      git('checkout', '--', path)
    else rmSync(join(root, path))
  }
  symlinkSync('source.ts', join(root, 'apps/product/link'))
  assert.equal(select().narrow, false)
  rmSync(join(root, 'apps/product/link'))
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'packages/core' }] }),
  )
  assert.equal(select().narrow, false)
  git('checkout', '--', 'config/product/zero-edit-exceptions.json')
  assert.equal(select(record('refs/heads/feature', base)).narrow, false)
  advertise('staging', product, false)
  assert.deepEqual(select(), { narrow: false, reason: 'stale tracking refs' })
  advertise('staging', product)
  assert.equal(select().narrow, false) // no diff from the current staging tip
  put('packages/core/kit.ts', 'Kit upgrade')
  git('add', 'packages/core/kit.ts')
  git('commit', '-qm', 'Kit upgrade on staging')
  const staging = head()
  assert.match(
    git('--no-replace-objects', 'diff', '--name-only', base, staging),
    /packages\/core\/kit.ts/,
  )
  git('replace', base, staging)
  assert.equal(git('diff', '--name-only', base, staging), '')
  assert.deepEqual(select(), { narrow: false, reason: 'local replace refs present' })
  git('replace', '-d', base)
  advertise('staging', staging)
  put('apps/product/source.ts', 'feature')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'feature')
  assert.equal(select().narrow, false) // first push has no proven staging PR
  assert.equal(select(record('refs/heads/feature', head(), base)).narrow, false)

  // A push destination behind the fetched main must not borrow the fetch remote's proof.
  const pushRemote = join(temp, 'push.git')
  git('init', '-q', '--bare', pushRemote)
  git('--git-dir', pushRemote, 'fetch', '-q', root, base)
  git('--git-dir', pushRemote, 'update-ref', 'refs/heads/main', base)
  advertise('main', staging)
  git('remote', 'set-url', '--push', 'origin', pushRemote)
  process.env.FIXTURE_REMOTE = pushRemote
  assert.deepEqual(select(), { narrow: false, reason: 'stale tracking refs' })
  process.env.FIXTURE_REMOTE = remote
  process.env.FIXTURE_GITHUB = '0'
  git('remote', 'set-url', '--delete', '--push', 'origin', pushRemote)
  const alias = join(temp, 'alias')
  git('remote', 'set-url', 'origin', alias)
  git('config', `url.${pushRemote}.pushInsteadOf`, alias)
  git('config', `url.${remote}.insteadOf`, pushRemote)
  assert.equal(git('remote', 'get-url', '--push', 'origin'), pushRemote)
  assert.equal(git('ls-remote', '--get-url', pushRemote), remote)
  assert.deepEqual(select(), {
    narrow: false,
    reason: 'push URL rewrites on fetch',
  })
  git('config', '--unset', `url.${pushRemote}.pushInsteadOf`)
  git('config', '--unset', `url.${remote}.insteadOf`)
  git('remote', 'set-url', 'origin', remote)
  git('config', `url.${remote} .insteadOf`, remote)
  const rewritten = execFileSync('git', ['ls-remote', '--get-url', remote], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(rewritten, `${remote} \n`)
  assert.deepEqual(select(), {
    narrow: false,
    reason: 'push URL rewrites on fetch',
  })
  git('config', '--unset', `url.${remote} .insteadOf`)
  git('remote', 'set-url', 'origin', alias)
  git('config', `url.${github}.pushInsteadOf`, alias)
  git('config', `url.${github}\r.insteadOf`, github)
  assert.equal(git('remote', 'get-url', '--push', 'origin'), github)
  const rewrittenCr = execFileSync('git', ['ls-remote', '--get-url', github], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(rewrittenCr, `${github}\r\n`)
  assert.deepEqual(select(), { narrow: false, reason: 'push URL rewrites on fetch' })
  git('config', '--unset', `url.${github}.pushInsteadOf`)
  git('config', '--unset', `url.${github}\r.insteadOf`)
  git('remote', 'set-url', 'origin', remote)
  process.env.FIXTURE_GITHUB = '1'
  advertise('main', base)

  // The shim proves both target identity and the staging PR.
  advertise('feature', staging)
  const pr = {
    number: 42,
    url: 'https://api.github.com/repos/fixture/product/pulls/42',
    html_url: 'https://github.com/fixture/product/pull/42',
    head: { sha: staging, ref: 'feature', repo: { full_name: 'fixture/product' } },
    base: { sha: staging, ref: 'staging', repo: { full_name: 'fixture/product' } },
  }
  const update = record('refs/heads/feature', head(), staging)
  process.env.FIXTURE_PR_JSON = JSON.stringify([{ ...pr, base: { ...pr.base, ref: 'main' } }])
  assert.equal(select(update).narrow, false)
  process.env.FIXTURE_PR_JSON = JSON.stringify([pr])
  assert.deepEqual(select(update), { narrow: true })
  process.env.FIXTURE_PR_JSON = JSON.stringify([
    {
      ...pr,
      head: { ...pr.head, repo: { full_name: 'Fixture/Product' } },
      base: { ...pr.base, repo: { full_name: 'Fixture/Product' } },
    },
  ])
  assert.deepEqual(select(update), { narrow: true })
  process.env.FIXTURE_REJECT_GH = '1'
  assert.equal(select(update).narrow, false)
  delete process.env.FIXTURE_REJECT_GH
  for (const bad of [
    [],
    [{ ...pr, head: { ...pr.head, sha: base } }],
    [{ ...pr, head: { ...pr.head, ref: 'other' } }],
    [{ ...pr, head: { ...pr.head, repo: { full_name: 'other/product' } } }],
    [{ ...pr, base: { ...pr.base, repo: { full_name: 'other/product' } } }],
    [{ ...pr, base: { ...pr.base, sha: base } }],
    [{ ...pr, html_url: 'https://other.invalid/42' }],
    [{ ...pr, html_url: undefined }],
  ]) {
    process.env.FIXTURE_PR_JSON = JSON.stringify(bad)
    assert.equal(select(update).narrow, false)
  }
  process.env.FIXTURE_PR_JSON = 'not JSON'
  assert.equal(select(update).narrow, false)
  process.env.FIXTURE_PR_JSON = JSON.stringify([pr, pr])
  assert.equal(select(update).narrow, false)
  // Divergent tips, with Kit change only on main and feature based on staging.
  git('switch', '-qc', 'divergent-main', base)
  put('packages/core/other.ts', 'main Kit change')
  git('add', 'packages/core/other.ts')
  git('commit', '-qm', 'Kit change on main')
  advertise('main', head())
  advertise('staging', product)
  git('switch', '-qc', 'divergent-feature', product)
  put('apps/product/source.ts', 'feature only')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'feature only')
  assert.equal(select().narrow, false)
  // A rewritten remote branch loses its Kit edit, visible only in the direct tree diff.
  advertise('main', base)
  advertise('staging', base)
  git('switch', '-qc', 'old-feature', base)
  put('packages/core/old.ts', 'old Kit change')
  git('add', 'packages/core/old.ts')
  git('commit', '-qm', 'old feature')
  const old = head()
  git('switch', '-q', 'divergent-feature')
  assert.equal(select(record('refs/heads/feature', head(), old)).narrow, false)

  // The PR merge can be empty although each direct comparison has Product changes.
  git('switch', '-qc', 'cherry-main', base)
  git('cherry-pick', product)
  put('apps/product/main-only.ts', 'second Product change')
  git('add', 'apps/product/main-only.ts')
  git('commit', '-qm', 'second Product change')
  const cherryMain = head()
  advertise('main', cherryMain)
  git('--git-dir', remote, 'update-ref', '-d', 'refs/heads/staging')
  git('update-ref', '-d', 'refs/remotes/origin/staging')
  git('switch', '-q', '--detach', product)
  assert.notEqual(git('diff', '--name-only', git('merge-base', cherryMain, product), product), '')
  assert.notEqual(git('diff', '--name-only', cherryMain, product), '')
  const merged = git('merge-tree', '--write-tree', '--no-messages', cherryMain, product)
  assert.equal(git('diff', '--name-only', cherryMain, merged), '')
  assert.deepEqual(select(), { narrow: false, reason: 'empty merge diff' })
  git('switch', '-q', 'cherry-main')
  put('apps/product/source.ts', 'conflicting main')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'main conflict')
  advertise('main', head())
  git('switch', '-qc', 'conflicting-feature', product)
  put('apps/product/source.ts', 'conflicting feature')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'feature conflict')
  assert.deepEqual(select(), { narrow: false, reason: 'cannot merge trunk and HEAD' })
  const worker = resolve(import.meta.dir, '../../packages/config/vitest-workers.mts')
  for (const [actions, expected] of [
    ['', 'undefined'],
    ['true', '100%'],
  ] as const) {
    const env = { ...process.env, CI: 'true', GITHUB_ACTIONS: actions }
    const result = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        '-e',
        `import { ciMaxWorkers } from ${JSON.stringify(worker)}; console.log(String(ciMaxWorkers))`,
      ],
      { env, encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), expected)
  }
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (previousGhHost === undefined) delete process.env.GH_HOST
  else process.env.GH_HOST = previousGhHost
  if (previousGhToken === undefined) delete process.env.GH_ENTERPRISE_TOKEN
  else process.env.GH_ENTERPRISE_TOKEN = previousGhToken
  delete process.env.FIXTURE_PR_JSON
  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
