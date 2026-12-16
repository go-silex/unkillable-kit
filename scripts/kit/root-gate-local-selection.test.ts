import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
const select = (updates = record()) =>
  localCoverageSelection(root, 'origin', updates, ['apps/product'])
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
  assert.deepEqual(select(), { narrow: false, reason: 'empty committed push diff' })
  put('apps/product/source.ts', 'product')
  assert.equal(select().narrow, false)
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'product')
  const product = head()
  put('apps/product/untracked.ts', 'untracked Product file')
  assert.deepEqual(select(), { narrow: true })
  put('packages/core/untracked.ts', 'untracked Kit file')
  assert.equal(select().narrow, false)
  rmSync(join(root, 'packages/core/untracked.ts'))
  rmSync(join(root, 'apps/product/untracked.ts'))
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
  assert.deepEqual(select(), { narrow: false, reason: 'stale tracking refs' })
  git('remote', 'set-url', '--delete', '--push', 'origin', pushRemote)
  advertise('main', base)

  // Reuse real Git for the fixture while substituting a GitHub URL and gh response.
  advertise('feature', staging)
  const bin = join(temp, 'bin')
  mkdirSync(bin)
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
if [ "$1" = remote ] && [ "$2" = get-url ] && [ "$FIXTURE_GITHUB" = 1 ]; then
  echo https://github.com/acme/product.git
  exit
fi
if [ "$1" = ls-remote ] && [ "$3" = https://github.com/acme/product.git ]; then
  shift 3
  exec "$FIXTURE_GIT" ls-remote --heads "$FIXTURE_REMOTE" "$@"
fi
exec "$FIXTURE_GIT" "$@"
`,
  )
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "%s" "$FIXTURE_PR_JSON"\n')
  chmodSync(join(bin, 'git'), 0o755)
  chmodSync(join(bin, 'gh'), 0o755)
  const previousPath = process.env.PATH
  Object.assign(process.env, {
    PATH: `${bin}:${previousPath}`,
    FIXTURE_GIT: realGit,
    FIXTURE_REMOTE: remote,
    FIXTURE_GITHUB: '1',
  })
  const pr = {
    head: { sha: staging, ref: 'feature', repo: { full_name: 'acme/product' } },
    base: { sha: staging, ref: 'staging', repo: { full_name: 'acme/product' } },
  }
  const update = record('refs/heads/feature', head(), staging)
  process.env.FIXTURE_PR_JSON = JSON.stringify([{ ...pr, base: { ...pr.base, ref: 'main' } }])
  assert.equal(select(update).narrow, false)
  process.env.FIXTURE_PR_JSON = JSON.stringify([pr])
  assert.deepEqual(select(update), { narrow: true })
  for (const bad of [
    [],
    [{ ...pr, head: { ...pr.head, sha: base } }],
    [{ ...pr, head: { ...pr.head, ref: 'other' } }],
    [{ ...pr, head: { ...pr.head, repo: { full_name: 'other/product' } } }],
    [{ ...pr, base: { ...pr.base, repo: { full_name: 'other/product' } } }],
    [{ ...pr, base: { ...pr.base, sha: base } }],
  ]) {
    process.env.FIXTURE_PR_JSON = JSON.stringify(bad)
    assert.equal(select(update).narrow, false)
  }
  process.env.FIXTURE_PR_JSON = 'not JSON'
  assert.equal(select(update).narrow, false)
  process.env.FIXTURE_PR_JSON = JSON.stringify([pr, pr])
  assert.equal(select(update).narrow, false)
  process.env.PATH = previousPath
  delete process.env.FIXTURE_GITHUB
  delete process.env.FIXTURE_GIT
  delete process.env.FIXTURE_REMOTE
  delete process.env.FIXTURE_PR_JSON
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
  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
