import assert from 'node:assert/strict'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { checkCompilerParity, checkFraming } from './checkout-compiler-test-cases'
import { createGateLaunch } from './gate-launch'
import { type createSuite, run } from './self-test'

const scanners = [
  ['check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT'],
  ['check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT'],
  ['check-qualified-refs.ts', 'QUALIFIED_REFS_ROOT'],
  ['check-banned-strings.ts', 'ZERO_EDIT_ROOT'],
] as const

type Context = {
  suite: ReturnType<typeof createSuite>
  dir: string
  env: NodeJS.ProcessEnv
  git: (...args: string[]) => void
  commit: () => void
  scan: (
    file: string,
    variable: string,
    extra?: NodeJS.ProcessEnv,
    tree?: string,
  ) => ReturnType<typeof run>
}

function refusesAll(
  c: Context,
  name: string,
  marker: RegExp,
  extra: NodeJS.ProcessEnv = {},
  location?: string,
) {
  for (const [file, variable] of scanners) {
    c.suite.test(`${file} refuses ${name}`, () => {
      const result = c.scan(file, variable, extra)
      assert.notEqual(result.code, 0, result.stdout)
      assert.match(result.stdout, marker)
      if (location) assert.ok(result.stdout.includes(`submodule "${location}"`), result.stdout)
    })
  }
}

function checkFlags(c: Context) {
  const target = 'packages/core/src/index.ts'
  for (const [flag, undo] of [
    ['--skip-worktree', '--no-skip-worktree'],
    ['--assume-unchanged', '--no-assume-unchanged'],
  ]) {
    c.git('update-index', flag, '--', target)
    refusesAll(c, flag, /skip.worktree|assume.unchanged/i)
    c.git('update-index', undo, '--', target)
  }
  c.git('update-index', '--assume-unchanged', '--', target)
  rmSync(join(c.dir, target))
  refusesAll(c, 'an assume-unchanged missing file', /assume.unchanged/i)
  c.git('update-index', '--no-assume-unchanged', '--', target)
  c.git('checkout', '--', target)
  const link = 'packages/core/dist'
  symlinkSync('src', join(c.dir, link))
  c.git('add', '--', link)
  c.commit()
  c.git('update-index', '--skip-worktree', '--', link)
  rmSync(join(c.dir, link))
  refusesAll(c, 'an absent excluded directory link', /skip.worktree/i)
  c.git('update-index', '--no-skip-worktree', '--', link)
  c.git('checkout', '--', link)
  c.git('rm', '-q', '--', link)
  c.commit()
  const binary = 'packages/core/src/unscanned.bin'
  writeFileSync(join(c.dir, binary), 'binary')
  c.git('add', '--', binary)
  c.commit()
  c.git('update-index', '--skip-worktree', '--', binary)
  rmSync(join(c.dir, binary))
  refusesAll(c, 'an absent out-of-scope binary hidden by Git', /skip.worktree/i)
  c.git('update-index', '--no-skip-worktree', '--', binary)
  c.git('rm', '-q', '--', binary)
  c.commit()
}

function checkTypes(c: Context) {
  const target = 'packages/core/src/index.ts'
  for (const kind of ['missing', 'directory', 'symlink']) {
    rmSync(join(c.dir, target))
    if (kind === 'directory') mkdirSync(join(c.dir, target))
    if (kind === 'symlink') symlinkSync('keep.ts', join(c.dir, target))
    for (const [file, variable] of scanners) {
      c.suite.test(`${file} preserves the live ${kind} replacement`, () => {
        const result = c.scan(file, variable)
        if (file === 'check-banned-strings.ts' && kind === 'symlink') {
          assert.equal(result.code, 1, result.stdout)
          assert.match(result.stdout, /not a regular file/)
        } else assert.equal(result.code, 0, result.stdout)
      })
    }
    rmSync(join(c.dir, target), { recursive: true, force: true })
    c.git('checkout', '--', target)
  }
  c.git('rm', '-q', '--', target)
  for (const [file, variable] of scanners) {
    c.suite.test(`${file} preserves staged deletion`, () => {
      const result = c.scan(file, variable)
      assert.equal(result.code, 0, result.stdout)
    })
  }
  c.git('reset', '-q', 'HEAD', '--', target)
  c.git('checkout', '--', target)
}

function checkSparse(c: Context) {
  const link = 'apps/example-api/sparse-link'
  symlinkSync('../../packages/core/src/index.ts', join(c.dir, link))
  c.git('add', '--', link)
  c.commit()
  const alternate = join(c.dir, '.git/alternate-index')
  copyFileSync(join(c.dir, '.git/index'), alternate)
  c.git('sparse-checkout', 'set', '--no-cone', '/apps/', '/config/', '/scripts/', '/tsconfig.json')
  assert.ok(lstatSync(join(c.dir, link)).isSymbolicLink())
  assert.equal(existsSync(join(c.dir, link)), false)
  refusesAll(c, 'sparse checkout', /sparse/i)
  refusesAll(c, 'sparse checkout with alternate index', /sparse/i, { GIT_INDEX_FILE: alternate })
  refusesAll(c, 'sparse checkout despite inherited config override', /sparse/i, {
    GIT_INDEX_FILE: alternate,
    GIT_CONFIG: '/dev/null',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sparseCheckout',
    GIT_CONFIG_VALUE_0: 'false',
  })
  c.git('sparse-checkout', 'disable')
  c.git('rm', '-q', '--', link)
  c.commit()
}

function checkSubmodules(c: Context) {
  const source = join(dirname(c.dir), 'submodule-source')
  mkdirSync(join(source, 'src'), { recursive: true })
  writeFileSync(join(source, 'src/input.ts'), 'export {}\n')
  const childGit = (dir: string, ...args: string[]) => {
    const result = run('git', ['-C', dir, ...args], { env: c.env })
    assert.equal(result.code, 0, result.stderr)
  }
  childGit(source, 'init', '-q')
  childGit(source, 'add', '-A')
  childGit(
    source,
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.com',
    'commit',
    '-qm',
    'seed',
  )
  const module = 'packages/core/vendor'
  c.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, module)
  c.commit()
  const child = join(c.dir, module)
  childGit(child, 'sparse-checkout', 'set', '--no-cone', '/missing/')
  refusesAll(c, 'sparse checkout inside a submodule', /sparse/i, {}, module)
  childGit(child, 'sparse-checkout', 'disable')
  childGit(child, 'update-index', '--assume-unchanged', '--', 'src/input.ts')
  rmSync(join(child, 'src/input.ts'))
  refusesAll(c, 'assume-unchanged missing submodule child', /assume.unchanged/i, {}, module)
  childGit(child, 'update-index', '--no-assume-unchanged', '--', 'src/input.ts')
  childGit(child, 'checkout', '--', 'src/input.ts')
  c.git('update-index', '--force-remove', '--', module)
  childGit(child, 'update-index', '--assume-unchanged', '--', 'src/input.ts')
  rmSync(join(child, 'src/input.ts'))
  refusesAll(c, 'hidden child in a HEAD-held submodule', /assume.unchanged/i, {}, module)
  childGit(child, 'update-index', '--no-assume-unchanged', '--', 'src/input.ts')
  childGit(child, 'checkout', '--', 'src/input.ts')
  c.git('reset', '-q', 'HEAD', '--', module)
  for (const [name, tracked] of [
    ['tracked\n.js', true],
    ['untracked\n.ts', false],
  ] as const) {
    const path = join(child, 'src', name)
    writeFileSync(path, 'export {}\n')
    if (tracked) childGit(child, 'add', '--', `src/${name}`)
    c.suite.test(
      `compiler framing refuses ${tracked ? 'tracked' : 'untracked'} submodule path`,
      () => {
        const result = c.scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT')
        assert.equal(result.code, 2, result.stdout)
        assert.match(result.stdout, /path contains CR or LF/)
      },
    )
    if (tracked) childGit(child, 'rm', '-q', '-f', '--', `src/${name}`)
    else rmSync(path)
  }
  childGit(child, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'nested')
  const nested = join(child, 'nested')
  childGit(nested, 'update-index', '--skip-worktree', '--', 'src/input.ts')
  rmSync(join(nested, 'src/input.ts'))
  refusesAll(c, 'skip-worktree in a nested submodule', /skip.worktree/i, {}, `${module}/nested`)
  childGit(nested, 'update-index', '--no-skip-worktree', '--', 'src/input.ts')
  childGit(nested, 'checkout', '--', 'src/input.ts')
  childGit(child, 'rm', '-q', '-f', '--', 'nested')
  c.git('rm', '-q', '-f', '--', module)
  c.commit()
}

function checkManifests(c: Context) {
  const source = 'packages/core/src/manifest-check.ts'
  const app = 'apps/example-api/package.json'
  writeFileSync(join(c.dir, source), "import '@kit/example-api'\n")
  c.git('add', '--', source)
  c.commit()
  const before = c.scan('check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT')
  c.git('update-index', '--skip-worktree', '--', app)
  rmSync(join(c.dir, app))
  c.suite.test('missing App manifest cannot hide a package-to-App violation', () => {
    const after = c.scan('check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT')
    assert.match(before.stdout, /R1/)
    assert.notEqual(after.code, 0, after.stdout)
    assert.match(after.stdout, /skip.worktree|missing/i)
  })
  c.git('update-index', '--no-skip-worktree', '--', app)
  c.git('checkout', '--', app)
  c.git('rm', '-q', '--', source)
  c.commit()
  const root = 'package.json'
  writeFileSync(join(c.dir, root), '{"scripts":{"typecheck:tooling":"bun check -p tsconfig.json"}}')
  c.git('add', '--', root)
  c.commit()
  const beforeRoot = c.scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT')
  c.git('update-index', '--skip-worktree', '--', root)
  rmSync(join(c.dir, root))
  c.suite.test('missing root manifest cannot hide a citation violation', () => {
    const after = c.scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT')
    assert.match(beforeRoot.stdout, /SCRIPTED root/)
    assert.notEqual(after.code, 0, after.stdout)
    assert.match(after.stdout, /skip.worktree|missing/i)
  })
  c.git('update-index', '--no-skip-worktree', '--', root)
  c.git('checkout', '--', root)
  c.git('rm', '-q', '--', root)
  c.commit()
}

/** Exercises real scanner exits, not inventory wiring. */
export function checkInventoryRegressions(
  suite: ReturnType<typeof createSuite>,
  dir: string,
  root: string,
  env: NodeJS.ProcessEnv,
) {
  const git = (...args: string[]) => {
    const result = run('git', args, { cwd: dir, env })
    assert.equal(result.code, 0, result.stderr)
  }
  const commit = () =>
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'seed')
  const scan = (file: string, variable: string, extra: NodeJS.ProcessEnv = {}, tree = dir) => {
    const scanner = join(root, 'scripts/kit', file)
    return run('bun', [...createGateLaunch(root, scanner).flags, scanner], {
      env: { ...env, [variable]: tree, ...extra },
      mergeOutput: true,
    })
  }
  const c = { suite, dir, git, commit, scan, env }
  checkFlags(c)
  checkTypes(c)
  checkSparse(c)
  checkSubmodules(c)
  checkManifests(c)
  checkFraming(c)
  checkCompilerParity(suite, dirname(dir), env, (tree) =>
    scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT', {}, tree),
  )
}
