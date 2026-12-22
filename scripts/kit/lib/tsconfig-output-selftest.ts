import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { type createSuite, run } from './self-test'

/** Exercise whole-record handling with explicit compiler output bytes. */
export function testCompilerOutput(c: {
  tmp: string
  scanner: string
  config: string
  env: NodeJS.ProcessEnv
  suite: ReturnType<typeof createSuite>
  seedTree: (tree: string) => void
  put: (tree: string, path: string, contents: string) => void
  stage: (tree: string) => void
}) {
  const kit = join(c.tmp, 'compiler-output-kit')
  const scanner = join(kit, 'scripts/kit/check-tsconfig-orphans.ts')
  const tsc = join(kit, 'node_modules/.bin/tsc')
  mkdirSync(dirname(scanner), { recursive: true })
  mkdirSync(dirname(tsc), { recursive: true })
  copyFileSync(c.scanner, scanner)
  symlinkSync(join(dirname(c.scanner), 'lib'), join(dirname(scanner), 'lib'))
  writeFileSync(
    tsc,
    `#!/usr/bin/env bun\nimport { appendFileSync, readFileSync } from 'node:fs'\nif (process.env.TEST_COMPILER_CALLS) appendFileSync(process.env.TEST_COMPILER_CALLS, process.argv.slice(2).join(' ') + '\\n')\nif (process.argv.includes('--showConfig')) process.stdout.write('{}')\nelse if (process.env.TEST_FAILED_WORKSPACE && process.argv.some((arg) => arg.endsWith('/packages/core/tsconfig.json'))) { process.stdout.write(Buffer.from([0x80])); process.exitCode = 1 }\nelse process.stdout.write(readFileSync(process.env.TEST_COMPILER_OUTPUT))\n`,
  )
  chmodSync(tsc, 0o755)
  const test = (
    name: string,
    tree: string,
    output: Buffer,
    code: number,
    marker: string,
    extra: NodeJS.ProcessEnv = {},
  ) => {
    const path = join(c.tmp, `${name}.bin`)
    writeFileSync(path, output)
    c.suite.test(name, () => {
      const result = run('bun', ['--no-env-file', `--config=${c.config}`, scanner], {
        env: { ...c.env, TSCONFIG_ORPHANS_ROOT: tree, TEST_COMPILER_OUTPUT: path, ...extra },
        mergeOutput: true,
      })
      assert.equal(result.code, code, result.stdout)
      assert.ok(result.stdout.includes(marker), result.stdout)
    })
  }
  const space = join(c.tmp, 'compiler-trailing-space')
  c.seedTree(space)
  c.put(space, 'scripts/kit/orphan.ts', 'export {}\n')
  c.stage(space)
  c.put(space, 'scripts/kit/orphan.ts ', 'export {}\n')
  test(
    'trailing-space sibling cannot cover orphan',
    space,
    Buffer.from(`${space}/scripts/kit/covered.ts\n${space}/scripts/kit/orphan.ts \n`),
    1,
    'ORPHAN scripts/kit/orphan.ts',
  )
  test(
    'non-absolute compiler diagnostic does not hide coverage',
    space,
    Buffer.from(
      `diagnostic text\n${space}/scripts/kit/covered.ts\n${space}/scripts/kit/orphan.ts\n`,
    ),
    0,
    '0 orphan(s)',
  )
  const failedWorkspace = join(c.tmp, 'compiler-failed-workspace')
  c.seedTree(failedWorkspace)
  c.put(failedWorkspace, 'packages/core/test/workspace.ts', 'export {}\n')
  c.stage(failedWorkspace)
  test(
    'invalid output in a failed workspace contributes no coverage',
    failedWorkspace,
    Buffer.from(`${failedWorkspace}/scripts/kit/covered.ts\n`),
    1,
    'ORPHAN packages/core/test/workspace.ts',
    { TEST_FAILED_WORKSPACE: '1' },
  )
  // Loading a program is the cost of this gate: one that cannot cover a remaining file is waste.
  const credited = join(c.tmp, 'compiler-credited-workspaces')
  c.seedTree(credited)
  for (const workspace of ['core', 'core-extra']) {
    c.put(
      credited,
      `packages/${workspace}/package.json`,
      `{"name":"@kit/${workspace}","scripts":{"typecheck":"tsc --noEmit -p tsconfig.json"}}\n`,
    )
    c.put(credited, `packages/${workspace}/tsconfig.json`, '{"include":["src","test"]}\n')
    c.put(credited, `packages/${workspace}/test/workspace.ts`, 'export {}\n')
  }
  c.stage(credited)
  const calls = join(c.tmp, 'compiler-calls')
  test(
    'a program that cannot cover a remaining file is not loaded',
    credited,
    Buffer.from(
      `${credited}/scripts/kit/covered.ts\n${credited}/packages/core/test/workspace.ts\n`,
    ),
    1,
    'ORPHAN packages/core-extra/test/workspace.ts',
    { TEST_COMPILER_CALLS: calls },
  )
  c.suite.test('only the root and the uncovered workspace reach the compiler', () => {
    const uncovered = join(credited, 'packages/core-extra/tsconfig.json')
    assert.deepEqual(readFileSync(calls, 'utf8').trimEnd().split('\n'), [
      `-p ${join(credited, 'tsconfig.json')} --noEmit --listFilesOnly --pretty false`,
      `-p ${uncovered} --showConfig`,
      `-p ${uncovered} --noEmit --listFilesOnly --pretty false`,
    ])
  })
  test(
    'missing listed input directory is refused',
    space,
    Buffer.from(
      `${space}/missing/file.ts\n${space}/scripts/kit/covered.ts\n${space}/scripts/kit/orphan.ts\n`,
    ),
    2,
    'directory is gone',
  )
  test(
    'non-directory listed input parent is refused',
    space,
    Buffer.from(
      `${space}/scripts/kit/covered.ts/file.ts\n${space}/scripts/kit/covered.ts\n${space}/scripts/kit/orphan.ts\n`,
    ),
    2,
    'directory is gone',
  )
  if (process.getuid?.() !== 0) {
    const inaccessible = join(space, 'inaccessible')
    mkdirSync(inaccessible)
    chmodSync(inaccessible, 0)
    try {
      test(
        'unreadable compiler input directory is refused',
        space,
        Buffer.from(`${inaccessible}/file.ts\n${space}/scripts/kit/covered.ts\n`),
        2,
        'cannot inspect compiler input directory',
      )
    } finally {
      chmodSync(inaccessible, 0o755)
    }
  } else c.suite.skip('unreadable compiler input directory is refused')
  if (process.platform !== 'linux') {
    c.suite.skip('non-UTF-8 compiler filename is refused')
    return
  }
  const raw = join(c.tmp, 'compiler-raw-name')
  c.seedTree(raw)
  c.put(raw, 'scripts/kit/name�.ts', 'export {}\n')
  c.stage(raw)
  const prefix = Buffer.from(`${raw}/scripts/kit/name`)
  const rawPath = Buffer.concat([prefix, Buffer.from([0x80]), Buffer.from('.ts')])
  writeFileSync(rawPath, 'export {}\n')
  test(
    'non-UTF-8 compiler filename is refused',
    raw,
    Buffer.concat([Buffer.from(`${raw}/scripts/kit/covered.ts\n`), rawPath, Buffer.from('\n')]),
    2,
    'invalid UTF-8',
  )
}
