import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { localCoverageSelection } from './root-gate-local-selection'

const root = mkdtempSync(join(tmpdir(), 'local-selection-'))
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
try {
  git('init', '-q')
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
  const base = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', base)
  const select = () => localCoverageSelection(root, 'origin', '', ['apps/product'])
  assert.match(select()!, /empty diff/)
  put('apps/product/source.ts', 'product')
  assert.equal(select(), undefined)
  for (const path of [
    'package.json',
    'bun.lock',
    'packages/core/file',
    'config/product/omitted-kit-apps.json',
    'config/product/inheritance.json',
    'config/product/zero-edit-exceptions.json',
  ]) {
    put(path, '{}')
    assert.ok(select(), path)
    if (
      path === 'config/product/inheritance.json' ||
      path === 'config/product/zero-edit-exceptions.json'
    )
      git('checkout', '--', path)
    else rmSync(join(root, path))
  }
  symlinkSync('source.ts', join(root, 'apps/product/link'))
  assert.match(select()!, /symlink/)
  rmSync(join(root, 'apps/product/link'))
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'packages/core' }] }),
  )
  assert.match(select()!, /exceptions/)
  git('checkout', '--', 'config/product/zero-edit-exceptions.json')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'product')
  assert.equal(select(), undefined)
  git('update-ref', 'refs/remotes/origin/staging', git('rev-parse', 'HEAD'))
  assert.match(select()!, /empty diff/)
  assert.ok(localCoverageSelection(root, 'missing', '', ['apps/product']))
  assert.ok(
    localCoverageSelection(
      root,
      'origin',
      `refs/heads/x ${git('rev-parse', 'HEAD')} refs/heads/x ${'b'.repeat(40)}`,
      ['apps/product'],
    ),
  )
  // A Product feature based on staging need not repeat Kit work already in staging.
  put('packages/core/kit.ts', 'Kit upgrade')
  git('add', 'packages/core/kit.ts')
  git('commit', '-qm', 'Kit upgrade on staging')
  const staging = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/staging', staging)
  put('apps/product/source.ts', 'feature')
  git('add', 'apps/product/source.ts')
  git('commit', '-qm', 'Product feature')
  const feature = git('rev-parse', 'HEAD')
  const zeros = '0'.repeat(40)
  assert.equal(select(), undefined)
  assert.ok(
    localCoverageSelection(
      root,
      'origin',
      `refs/heads/feature ${feature} refs/heads/main ${zeros}`,
      ['apps/product'],
    ),
  )
  assert.ok(
    localCoverageSelection(
      root,
      'origin',
      `refs/heads/feature ${feature} refs/heads/feature ${base}`,
      ['apps/product'],
    ),
  )

  // Merge incomparable trunk histories: both merge bases must be checked.
  git('switch', '-qc', 'divergent-main', base)
  put('packages/core/other.ts', 'different Kit change')
  git('add', 'packages/core/other.ts')
  git('commit', '-qm', 'Kit change on main')
  const main = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', main)
  git('switch', '-qc', 'divergent-feature', feature)
  git('merge', '-q', '--no-ff', '-m', 'Merge divergent main', main)
  assert.ok(select(), 'divergent trunk merge bases retain the full bar')
  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
