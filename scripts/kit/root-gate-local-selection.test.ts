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
  assert.equal(select(), undefined)
  assert.ok(localCoverageSelection(root, 'missing', '', ['apps/product']))
  assert.ok(
    localCoverageSelection(
      root,
      'origin',
      `refs/heads/x ${git('rev-parse', 'HEAD')} refs/heads/x ${'b'.repeat(40)}`,
      ['apps/product'],
    ),
  )
  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
