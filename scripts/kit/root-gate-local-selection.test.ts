import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  assert.deepEqual(select(), { narrow: false, reason: 'empty diff' })
  put('apps/product/source.ts', 'product')
  assert.deepEqual(select(), { narrow: true })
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
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'product')
  const product = head()
  assert.equal(select(record('refs/heads/feature', base)).narrow, false)
  advertise('staging', product, false)
  assert.deepEqual(select(), { narrow: false, reason: 'stale tracking refs' })
  advertise('staging', product)
  assert.equal(select().narrow, false) // no diff from the current staging tip
  put('packages/core/kit.ts', 'Kit upgrade')
  git('add', 'packages/core/kit.ts')
  git('commit', '-qm', 'Kit upgrade on staging')
  advertise('staging', head())
  put('apps/product/source.ts', 'feature')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'feature')
  assert.deepEqual(select(), { narrow: true })
  assert.equal(select(record('refs/heads/feature', head(), base)).narrow, false)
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
