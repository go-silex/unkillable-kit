import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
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
  git('update-ref', 'refs/heads/refs/remotes/origin/main', base)
  git('update-ref', '-d', 'refs/remotes/origin/main')
  assert.match(select()!, /unreadable main tracking ref/)
  git('update-ref', 'refs/remotes/origin/main', base)
  git('update-ref', '-d', 'refs/heads/refs/remotes/origin/main')
  put('.git/refs/remotes/origin/staging', 'broken ref\n')
  assert.match(select()!, /unreadable staging tracking ref/)
  rmSync(join(root, '.git/refs/remotes/origin/staging'))
  for (const [key, value] of [
    ['extensions.partialClone', 'origin'],
    ['remote.origin.promisor', 'true'],
  ]) {
    git('config', key, value)
    assert.match(select()!, /partial clone repository/)
    git('config', '--unset', key)
  }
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

  git('switch', '-qc', 'no-exceptions', stagingHead)
  rmSync(join(root, 'config/product/zero-edit-exceptions.json'))
  const noExceptions = commit('No exceptions file')
  git('update-ref', 'refs/remotes/origin/main', noExceptions)
  git('update-ref', '-d', 'refs/remotes/origin/staging')
  put('apps/product/another.ts', 'another')
  commit('Product edit without exceptions file')
  assert.equal(select(), undefined)

  const tree = git('rev-parse', `${product}^{tree}`)
  const first = git('commit-tree', tree, '-p', product, '-m', 'first')
  const second = git('commit-tree', tree, '-p', product, '-m', 'second')
  const left = git('commit-tree', tree, '-p', first, '-p', second, '-m', 'left merge')
  const right = git('commit-tree', tree, '-p', second, '-p', first, '-m', 'right merge')
  git('switch', '-qc', 'criss-cross', right)
  git('update-ref', 'refs/remotes/origin/main', left)
  assert.match(select()!, /ambiguous merge base/)
  git('update-ref', 'refs/remotes/origin/main', product)
  git('update-ref', 'refs/remotes/origin/staging', left)
  assert.match(select()!, /ambiguous merge base/)
  git('update-ref', '-d', 'refs/remotes/origin/staging')
  assert.match(select(record('refs/heads/feature', left))!, /ambiguous merge base/)

  // Grafted history (info/grafts and GIT_GRAFT_FILE) must fail closed even when hiding a Kit change
  git('switch', '-qc', 'graft-test', base)
  put('packages/core/hidden.ts', 'export const hidden = 1\n')
  const kitEdit = commit('Kit edit')
  put('apps/product/on-top.ts', 'export const top = 1\n')
  const productOnKit = commit('Product edit on top of Kit edit')
  git('update-ref', 'refs/remotes/origin/main', base)
  assert.match(select()!, /non-Product path: packages\/core\/hidden\.ts/)
  const graftsPath = join(root, '.git', 'info', 'grafts')
  writeFileSync(graftsPath, `${productOnKit} ${base}\n`)
  assert.match(select()!, /grafted repository/)
  rmSync(graftsPath)
  const previousGraftEnv = process.env.GIT_GRAFT_FILE
  try {
    process.env.GIT_GRAFT_FILE = join(root, 'external-grafts')
    writeFileSync(process.env.GIT_GRAFT_FILE, `${productOnKit} ${base}\n`)
    assert.match(select()!, /grafted repository/)
  } finally {
    if (previousGraftEnv === undefined) delete process.env.GIT_GRAFT_FILE
    else process.env.GIT_GRAFT_FILE = previousGraftEnv
    rmSync(join(root, 'external-grafts'), { force: true })
  }
  assert.ok(kitEdit)

  // Committed non-Product gitlink update hidden by .gitmodules ignore = all must still fail closed
  git('switch', '-qc', 'gitlink-test', base)
  put(
    '.gitmodules',
    '[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = https://example.com/sub.git\n\tignore = all\n',
  )
  mkdirSync(join(root, 'vendor/sub'), { recursive: true })
  git('add', '.gitmodules')
  git('update-index', '--add', '--cacheinfo', `160000,${base},vendor/sub`)
  git('commit', '-qm', 'Add ignored non-Product gitlink')
  const gitlinkBase = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/main', gitlinkBase)
  git('update-index', '--cacheinfo', `160000,${product},vendor/sub`)
  put('apps/product/gitlink-touch.ts', 'export const g = 1\n')
  git('add', 'apps/product/gitlink-touch.ts')
  git('commit', '-qm', 'Update ignored non-Product gitlink alongside Product file')
  assert.match(select()!, /non-Product path: vendor\/sub/)

  // Dash-prefixed remote name must fail closed without passing an option to Git
  assert.equal(
    localCoverageSelection(root, '--mirror', record(), ['apps/product']),
    'invalid remote name',
  )

  // Alternate replace ref namespace via GIT_REPLACE_REF_BASE must fail closed
  const previousReplaceBase = process.env.GIT_REPLACE_REF_BASE
  try {
    process.env.GIT_REPLACE_REF_BASE = 'refs/alt-replace/'
    assert.match(select()!, /local replace refs/)
  } finally {
    if (previousReplaceBase === undefined) delete process.env.GIT_REPLACE_REF_BASE
    else process.env.GIT_REPLACE_REF_BASE = previousReplaceBase
  }

  // Separate git-dir with trailing space and info/grafts must still be detected
  const spaceParent = mkdtempSync(join(tmpdir(), 'local-selection-space-'))
  try {
    const spaceWork = join(spaceParent, 'work')
    const spaceGit = join(spaceParent, 'gitdir ')
    mkdirSync(spaceWork)
    const sgit = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: spaceWork,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    const sput = (path: string, value: string) => {
      mkdirSync(dirname(join(spaceWork, path)), { recursive: true })
      writeFileSync(join(spaceWork, path), value)
    }
    const scommit = (msg: string) => {
      sgit('add', '-A')
      sgit('commit', '-qm', msg)
      return sgit('rev-parse', 'HEAD')
    }
    sgit('init', '-q', `--separate-git-dir=${spaceGit}`, '-b', 'main')
    sgit('config', 'user.name', 'Test')
    sgit('config', 'user.email', 'test@example.com')
    sput(
      'config/kit/zero-edit-zones.json',
      JSON.stringify({
        protected_prefixes: ['apps/example/'],
        omittable_apps: [],
        exceptions_file: 'config/product/zero-edit-exceptions.json',
      }),
    )
    sput('config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'a'.repeat(40) }))
    sput('apps/product/package.json', JSON.stringify({ name: '@p/product' }))
    sput('apps/product/source.ts', 'export const a = 1\n')
    const sbase = scommit('base')
    sgit('update-ref', 'refs/remotes/origin/main', sbase)
    sgit('switch', '-qc', 'feat')
    sput('apps/product/source.ts', 'export const a = 2\n')
    const shead = scommit('product edit')
    const srecord = `refs/heads/feat ${shead} refs/heads/feat ${'0'.repeat(40)}`
    assert.equal(localCoverageSelection(spaceWork, 'origin', srecord, ['apps/product']), undefined)
    writeFileSync(join(spaceGit, 'info', 'grafts'), `${shead} ${sbase}\n`)
    assert.match(
      localCoverageSelection(spaceWork, 'origin', srecord, ['apps/product'])!,
      /grafted repository/,
    )
  } finally {
    rmSync(spaceParent, { recursive: true, force: true })
  }

  // Non-UTF-8 separate git-dir must fail closed rather than looking up a lossily decoded path
  if (process.platform === 'linux') {
    const nonUtf8Parent = mkdtempSync(join(tmpdir(), 'local-selection-nonutf8-'))
    try {
      const nonUtf8Work = join(nonUtf8Parent, 'work')
      mkdirSync(nonUtf8Work)
      execFileSync(
        'bash',
        ['-c', 'git init -q --separate-git-dir="$1/git-"$\'\\xff\' -b main', '_', nonUtf8Parent],
        { cwd: nonUtf8Work, stdio: 'ignore' },
      )
      const ngit = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: nonUtf8Work,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
      const nput = (path: string, value: string) => {
        mkdirSync(dirname(join(nonUtf8Work, path)), { recursive: true })
        writeFileSync(join(nonUtf8Work, path), value)
      }
      const ncommit = (msg: string) => {
        ngit('add', '-A')
        ngit('commit', '-qm', msg)
        return ngit('rev-parse', 'HEAD')
      }
      ngit('config', 'user.name', 'Test')
      ngit('config', 'user.email', 'test@example.com')
      nput(
        'config/kit/zero-edit-zones.json',
        JSON.stringify({
          protected_prefixes: ['apps/example/'],
          omittable_apps: [],
          exceptions_file: 'config/product/zero-edit-exceptions.json',
        }),
      )
      nput('config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'a'.repeat(40) }))
      nput('apps/product/package.json', JSON.stringify({ name: '@p/product' }))
      nput('apps/product/source.ts', 'export const a = 1\n')
      const nbase = ncommit('base')
      ngit('update-ref', 'refs/remotes/origin/main', nbase)
      ngit('switch', '-qc', 'feat')
      nput('apps/product/source.ts', 'export const a = 2\n')
      const nhead = ncommit('product edit')
      const nrecord = `refs/heads/feat ${nhead} refs/heads/feat ${'0'.repeat(40)}`
      assert.match(
        localCoverageSelection(nonUtf8Work, 'origin', nrecord, ['apps/product'])!,
        /cannot prove selection/,
      )
    } finally {
      execFileSync('rm', ['-rf', nonUtf8Parent], { stdio: 'ignore' })
    }
  }

  // Dangling staging symref must fail closed on files backend (all Git versions)
  git('switch', '-qc', 'dangling-staging-files', product)
  git('update-ref', 'refs/remotes/origin/main', base)
  git('symbolic-ref', 'refs/remotes/origin/staging', 'refs/remotes/origin/dangling')
  assert.match(select()!, /unreadable staging tracking ref/)
  git('symbolic-ref', '-d', 'refs/remotes/origin/staging')
  assert.equal(select(), undefined)

  // Reftable repo with dangling refs/remotes/origin/staging symref must fail closed (Git >= 2.45)
  const reftableRoot = mkdtempSync(join(tmpdir(), 'local-selection-reftable-'))
  try {
    const initReftable = spawnSync('git', ['init', '-q', '--ref-format=reftable', '-b', 'main'], {
      cwd: reftableRoot,
      stdio: 'ignore',
    })
    if (initReftable.status === 0) {
      const rgit = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: reftableRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim()
      const rput = (path: string, value: string) => {
        mkdirSync(dirname(join(reftableRoot, path)), { recursive: true })
        writeFileSync(join(reftableRoot, path), value)
      }
      const rcommit = (msg: string) => {
        rgit('add', '-A')
        rgit('commit', '-qm', msg)
        return rgit('rev-parse', 'HEAD')
      }
      rgit('config', 'user.name', 'Test')
      rgit('config', 'user.email', 'test@example.com')
      rput(
        'config/kit/zero-edit-zones.json',
        JSON.stringify({
          protected_prefixes: ['apps/example/'],
          omittable_apps: [],
          exceptions_file: 'config/product/zero-edit-exceptions.json',
        }),
      )
      rput('config/product/inheritance.json', JSON.stringify({ upstreamCommit: 'a'.repeat(40) }))
      rput('apps/product/package.json', JSON.stringify({ name: '@p/product' }))
      rput('apps/product/source.ts', 'export const a = 1\n')
      const rbase = rcommit('base')
      rgit('update-ref', 'refs/remotes/origin/main', rbase)
      rgit('switch', '-qc', 'feat')
      rput('apps/product/source.ts', 'export const a = 2\n')
      const rhead = rcommit('product edit')
      const rrecord = `refs/heads/feat ${rhead} refs/heads/feat ${'0'.repeat(40)}`
      rgit('symbolic-ref', 'refs/remotes/origin/staging', 'refs/remotes/origin/dangling')
      assert.match(
        localCoverageSelection(reftableRoot, 'origin', rrecord, ['apps/product'])!,
        /unreadable staging tracking ref/,
      )
      rgit('symbolic-ref', '-d', 'refs/remotes/origin/staging')
      assert.equal(
        localCoverageSelection(reftableRoot, 'origin', rrecord, ['apps/product']),
        undefined,
      )
    }
  } finally {
    rmSync(reftableRoot, { recursive: true, force: true })
  }

  console.log('root-gate-local-selection: OK')
} finally {
  rmSync(root, { recursive: true, force: true })
}
