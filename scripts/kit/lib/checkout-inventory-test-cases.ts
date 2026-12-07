import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGateLaunch } from './gate-launch'
import { type createSuite, run } from './self-test'

/** Exercises the public scanner policies against one committed checkout. */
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
  const scanners = [
    ['check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT'],
    ['check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT'],
    ['check-qualified-refs.ts', 'QUALIFIED_REFS_ROOT'],
    ['check-banned-strings.ts', 'ZERO_EDIT_ROOT'],
  ] as const
  const scan = (file: string, variable: string) => {
    const scanner = join(root, 'scripts/kit', file)
    return run('bun', [...createGateLaunch(root, scanner).flags, scanner], {
      env: { ...env, [variable]: dir },
      mergeOutput: true,
    })
  }
  const target = 'packages/core/src/index.ts'
  const outside = 'outside.bin'
  writeFileSync(join(dir, outside), 'ignored')
  git('add', '--', outside)
  commit()
  git('update-index', '--skip-worktree', outside)
  rmSync(join(dir, outside))
  for (const [file, variable] of scanners) {
    suite.test(`${file} ignores an out-of-scope skip-worktree path`, () => {
      const result = scan(file, variable)
      assert.equal(result.code, 0, result.stdout)
    })
  }
  git('update-index', '--no-skip-worktree', outside)
  git('checkout', '--', outside)
  const packageBinary = 'packages/core/src/asset.bin'
  writeFileSync(join(dir, packageBinary), 'not scanned')
  git('add', '--', packageBinary)
  commit()
  git('update-index', '--skip-worktree', packageBinary)
  rmSync(join(dir, packageBinary))
  suite.test('import boundaries ignores a missing unscanned package binary', () => {
    const result = scan('check-import-boundaries.ts', 'IMPORT_BOUNDARY_ROOT')
    assert.equal(result.code, 0, result.stdout)
  })
  git('update-index', '--no-skip-worktree', packageBinary)
  git('checkout', '--', packageBinary)
  git('rm', '-q', '--', packageBinary)
  commit()
  const nested = ['packages/core/nested/package.json', 'packages/core/nested/tsconfig.json']
  mkdirSync(join(dir, 'packages/core/nested'))
  for (const path of nested) writeFileSync(join(dir, path), '{}\n')
  git('add', '--', ...nested)
  commit()
  git('update-index', '--skip-worktree', ...nested)
  for (const path of nested) rmSync(join(dir, path))
  suite.test('tsconfig ignores missing nested files outside workspace policy', () => {
    const result = scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT')
    assert.equal(result.code, 0, result.stdout)
  })
  git('update-index', '--no-skip-worktree', ...nested)
  git('checkout', '--', ...nested)
  git('rm', '-q', '--', ...nested)
  commit()
  function checkMissing() {
    for (const mode of ['sparse', 'skip-worktree']) {
      if (mode === 'sparse') {
        git(
          'sparse-checkout',
          'set',
          '--no-cone',
          '/apps/',
          '/config/',
          '/scripts/',
          '/tsconfig.json',
        )
      } else {
        git('update-index', '--skip-worktree', target)
        rmSync(join(dir, target))
      }
      for (const [file, variable] of scanners) {
        suite.test(`${file} refuses missing ${mode} content`, () => {
          const result = scan(file, variable)
          assert.notEqual(result.code, 0, result.stdout)
          assert.match(result.stdout, /skip-worktree|sparse checkout/i)
          assert.ok(result.stdout.includes(target), result.stdout)
        })
      }
      if (mode === 'sparse') git('sparse-checkout', 'disable')
      else {
        git('update-index', '--no-skip-worktree', target)
        git('checkout', '--', target)
      }
    }
    git('rm', '-q', '--', target)
    for (const [file, variable] of scanners) {
      suite.test(`${file} preserves staged deletion`, () => {
        const result = scan(file, variable)
        assert.equal(result.code, 0, result.stdout)
      })
    }
  }
  checkMissing()
  function checkLineBreaks() {
    writeFileSync(
      join(dir, 'packages/core/package.json'),
      '{"name":"core","scripts":{"typecheck":"tsc --noEmit -p tsconfig.json"}}',
    )
    writeFileSync(join(dir, 'packages/core/tsconfig.json'), '{"include":["src"]}')
    writeFileSync(join(dir, 'packages/core/src/owned.ts'), 'export {}\n')
    git('add', '-A')
    commit()
    function checkPath(char: string, state: string) {
      const directory = state === 'workspace' ? 'packages/core/src' : 'scripts/kit'
      const name = `${directory}/a${char}b.ts`
      writeFileSync(join(dir, name), 'export {}\n')
      git('add', '--', name)
      if (state === 'missing') rmSync(join(dir, name))
      if (state === 'staged-delete') {
        commit()
        git('rm', '-q', '--', name)
      }
      suite.test(`tsconfig refuses ${JSON.stringify(char)} in ${state} tracked path`, () => {
        const result = scan('check-tsconfig-orphans.ts', 'TSCONFIG_ORPHANS_ROOT')
        assert.notEqual(result.code, 0, result.stdout)
        assert.match(result.stdout, /newline|line break|carriage return/i)
      })
      if (state === 'staged-delete') commit()
      else {
        git('rm', '-q', '-f', '--cached', '--', name)
        rmSync(join(dir, name), { force: true })
      }
    }
    for (const char of ['\n', '\r'])
      for (const state of ['live', 'workspace', 'missing', 'staged-delete']) checkPath(char, state)
  }
  checkLineBreaks()
}
