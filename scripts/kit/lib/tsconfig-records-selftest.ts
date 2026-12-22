import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { type createSuite, run } from './self-test'
import { checkCompilerParity } from './tsconfig-compiler-parity-selftest'
import { testCompilerOutput } from './tsconfig-output-selftest'

export function testCompilerRecords(c: {
  tmp: string
  seedTree: (tree: string) => void
  put: (tree: string, path: string, contents: string) => void
  stage: (tree: string) => void
  assertCase: (name: string, expected: number, tree: string, marker: string) => void
  suite: ReturnType<typeof createSuite>
  env: NodeJS.ProcessEnv
  scanner: string
  config: string
}) {
  const tree = join(c.tmp, 'compiler-failed-root')
  c.seedTree(tree)
  const orphan = 'scripts/kit/orphan.ts'
  c.put(tree, orphan, 'export {}\n')
  const missing = `missing\n${tree}/${orphan}\nmissing.ts`
  c.put(tree, 'tsconfig.json', JSON.stringify({ files: ['scripts/kit/covered.ts', missing] }))
  c.stage(tree)
  c.assertCase('root compiler error cannot credit a diagnostic fragment', 2, tree, 'exit 1')

  const syntax = join(c.tmp, 'compiler-root-syntax')
  c.seedTree(syntax)
  c.put(syntax, 'scripts/kit/covered.ts', 'export const = 1\n')
  c.stage(syntax)
  c.assertCase('root syntax error fails the gate', 2, syntax, 'TS1134')

  for (const kind of ['tracked', 'ignored', 'outside'] as const) {
    const lfTree = join(c.tmp, `compiler-lf-${kind}`)
    c.seedTree(lfTree)
    c.put(lfTree, orphan, 'export {}\n')
    const injected = `prefix\n${lfTree}/${orphan}\ntail.js`
    const input = kind === 'outside' ? join(c.tmp, `outside-${injected}`) : injected
    c.put(
      kind === 'outside' ? c.tmp : lfTree,
      kind === 'outside' ? relative(c.tmp, input) : input,
      'export {}\n',
    )
    if (kind === 'ignored') c.put(lfTree, '.gitignore', 'prefix*\n')
    c.put(
      lfTree,
      'tsconfig.json',
      JSON.stringify({
        compilerOptions: { allowJs: true },
        files: ['scripts/kit/covered.ts', input],
      }),
    )
    c.stage(lfTree)
    if (kind !== 'outside') {
      const tracked = run('git', ['ls-files', '--error-unmatch', '--', injected], {
        cwd: lfTree,
        env: c.env,
      })
      assert.equal(tracked.code === 0, kind === 'tracked')
      if (kind === 'ignored') {
        const ignored = run('git', ['check-ignore', '--', injected], { cwd: lfTree, env: c.env })
        assert.equal(ignored.code, 0, ignored.stderr)
      }
    }
    c.assertCase(`LF ${kind} compiler filename fragment is refused`, 2, lfTree, 'LF')
  }
  // Refused even though the workspace has no file left to cover: no program goes unvalidated.
  const lfWorkspace = join(c.tmp, 'compiler-lf-workspace')
  c.seedTree(lfWorkspace)
  c.stage(lfWorkspace)
  c.put(lfWorkspace, 'packages/core/src/note\nname.txt', 'not an input\n')
  c.assertCase('LF entry beside a covered workspace input is refused', 2, lfWorkspace, 'LF')

  // Listings run together, so a trace directory two projects share must stay unwritten.
  const traced = join(c.tmp, 'compiler-trace')
  c.seedTree(traced)
  const generateTrace = join(traced, 'trace')
  c.put(
    traced,
    'tsconfig.json',
    JSON.stringify({ compilerOptions: { generateTrace }, include: ['scripts/kit'] }),
  )
  c.put(
    traced,
    'packages/core/tsconfig.json',
    JSON.stringify({ compilerOptions: { generateTrace }, include: ['src'] }),
  )
  c.stage(traced)
  c.assertCase('projects that share a trace directory are listed', 0, traced, '0 orphan(s)')
  c.suite.test('listing a project writes no trace', () => {
    assert.equal(existsSync(generateTrace), false)
  })

  const cr = join(c.tmp, 'compiler-cr')
  c.seedTree(cr)
  c.put(cr, 'scripts/kit/cr\rname/file.ts', 'export {}\n')
  c.put(cr, 'tsconfig.json', JSON.stringify({ include: ['scripts/kit/**/*.ts'] }))
  c.stage(cr)
  c.assertCase('CR in a compiler filename remains legal', 0, cr, '0 orphan(s)')

  const large = join(c.tmp, 'compiler-large')
  c.seedTree(large)
  for (let i = 0; i < 400; i++) c.put(large, `scripts/kit/many/file-${i}.ts`, 'export {}\n')
  c.stage(large)
  c.assertCase('large compiler project retains coverage', 0, large, '0 orphan(s)')

  testCompilerOutput(c)
  checkCompilerParity(c.suite, c.tmp, c.env, (tree) =>
    run('bun', ['--no-env-file', `--config=${c.config}`, c.scanner], {
      env: { ...c.env, TSCONFIG_ORPHANS_ROOT: tree },
      mergeOutput: true,
    }),
  )
}
