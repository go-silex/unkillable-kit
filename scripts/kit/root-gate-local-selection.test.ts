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
const zeros = '0'.repeat(40)
const head = () => git('rev-parse', 'HEAD')
const record = (ref = 'refs/heads/feature', old = zeros, sha = head()) =>
  `refs/heads/feature ${sha} ${ref} ${old}`
const select = (updates = record(), apps = ['apps/product']) =>
  localCoverageSelection(root, 'origin', updates, apps)
function commit(message: string) {
  git('add', '--all')
  git('commit', '-qm', message)
  return head()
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
  const base = commit('base')
  git('update-ref', 'refs/remotes/origin/main', base)
  assert.match(select()!, /empty committed diff/)
  put('apps/product/source.ts', 'product')
  assert.match(select()!, /dirty or untracked/)
  const product = commit('product')
  assert.equal(select(), undefined)
  put('docs/product/notes.md', 'Product notes')
  commit('Product documentation')
  assert.equal(select(), undefined)
  assert.ok(select('', ['apps/product']))
  assert.ok(select(record('refs/heads/main')))
  assert.ok(select(record('refs/heads/staging')))
  assert.ok(select(record('refs/tags/v1')))
  assert.ok(select(record('refs/heads/feature', 'b'.repeat(40))))
  assert.ok(select(record('refs/heads/feature', zeros, base)))
  assert.ok(select(record(), []))
  assert.ok(select(record(), ['apps/missing']))
  assert.ok(localCoverageSelection(root, 'missing', record(), ['apps/product']))
  for (const path of [
    'package.json',
    'bun.lock',
    'packages/core/file',
    'config/product/omitted-kit-apps.json',
  ]) {
    put(path, '{}')
    assert.match(select()!, /dirty or untracked/, path)
    rmSync(join(root, path))
  }
  git('update-index', '--assume-unchanged', 'apps/product/source.ts')
  assert.match(select()!, /hidden index/)
  git('update-index', '--no-assume-unchanged', 'apps/product/source.ts')
  git('update-index', '--skip-worktree', 'apps/product/source.ts')
  assert.match(select()!, /hidden index/)
  git('update-index', '--no-skip-worktree', 'apps/product/source.ts')
  git('update-ref', `refs/replace/${base}`, product)
  assert.match(select()!, /replace refs/)
  git('update-ref', '-d', `refs/replace/${base}`)
  for (const [index, path] of [
    'package.json',
    'bun.lock',
    'packages/core/file',
    'config/product/omitted-kit-apps.json',
  ].entries()) {
    git('switch', '-qc', `unsafe-${index}`, product)
    put(path, '{}')
    commit('unsafe path')
    assert.match(select()!, /non-Product path/, path)
  }
  git('switch', '-qc', 'staging', base)
  put('package.json', '{}')
  const staging = commit('Kit on staging')
  git('update-ref', 'refs/remotes/origin/staging', staging)
  git('switch', '-qc', 'staging-feature')
  put('apps/product/staging.ts', 'feature')
  const stagingHead = commit('Product on staging')
  assert.equal(select(), undefined)
  assert.ok(select(record('refs/heads/feature', base)))
  assert.equal(select(record('refs/heads/feature', staging)), undefined)
  put('config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'b'.repeat(40) }))
  commit('Kit upgrade')
  assert.match(select()!, /Kit upgrade/)
  git('switch', '-qc', 'exceptions', stagingHead)
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'packages/core' }] }),
  )
  commit('exception')
  assert.match(select()!, /exceptions/)
  git('switch', '-qc', 'link', stagingHead)
  symlinkSync('source.ts', join(root, 'apps/product/link'))
  commit('symlink')
  assert.match(select()!, /symlink/)
  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
