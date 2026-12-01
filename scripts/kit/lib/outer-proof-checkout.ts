import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseKitRoster, ZONES_FILE } from './kit-apps.ts'
import { declareOmission } from './omission-fixture.ts'

const PRODUCT_APP = 'apps/example-product-api'

/**
 * A Product that omits `example-api` holds no Kit partition and declares one of its own
 * (ADR-0027 D5): one App with two test files, partitioned into 2 parts. Its rows join the
 * inherited lock at the head of each table, which Bun reads as data; its Vitest is the range a
 * Package declares, so the frozen install resolves it from rows the lock already holds.
 */
function addPartitionedProductApp(tree: string) {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true })
    writeFileSync(join(tree, path), text)
  }
  const name = PRODUCT_APP.slice('apps/'.length)
  const core = JSON.parse(readFileSync(join(tree, 'packages/core/package.json'), 'utf8'))
  const devDependencies = { vitest: core.devDependencies.vitest }
  const manifest = {
    name,
    private: true,
    type: 'module',
    scripts: {
      typecheck: 'bun check --no-script --no-pretty -p tsconfig.json',
      'test:coverage': 'vitest run --coverage',
    },
    devDependencies,
  }
  put(`${PRODUCT_APP}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`)
  put(
    `${PRODUCT_APP}/tsconfig.json`,
    [
      '{',
      '  "extends": "../../packages/config/tsconfig.base.json",',
      '  "compilerOptions": { "noEmit": true, "types": [], "lib": ["ES2022"] },',
      '  "include": ["src"]',
      '}',
      '',
    ].join('\n'),
  )
  put(
    `${PRODUCT_APP}/vitest.config.ts`,
    [
      "import { defineConfig } from 'vitest/config'",
      "import { makeCoverage } from '../../packages/config/vitest-coverage.mts'",
      '',
      'export default defineConfig({',
      '  test: {',
      "    include: ['src/**/*.test.ts'],",
      // Root refuses an App without a positive floor on a measured metric (ADR-0024 D2).
      `    coverage: makeCoverage('${name}', { lines: 100 }),`,
      '  },',
      '})',
      '',
    ].join('\n'),
  )
  put(`${PRODUCT_APP}/src/value.ts`, 'export const double = (value: number) => value * 2\n')
  for (const [file, input, output] of [
    ['double', 2, 4],
    ['zero', 0, 0],
  ] as const)
    put(
      `${PRODUCT_APP}/src/${file}.test.ts`,
      [
        "import { expect, test } from 'vitest'",
        "import { double } from './value'",
        '',
        `test('${file}', () => expect(double(${input})).toBe(${output}))`,
        '',
      ].join('\n'),
    )
  put('config/product/coverage-order.txt', `high ${PRODUCT_APP}\n`)
  put('config/product/coverage-partitions.txt', `${PRODUCT_APP} 2\n`)
  const lockPath = join(tree, 'bun.lock')
  const workspace = JSON.stringify({ name, devDependencies })
  const lock = readFileSync(lockPath, 'utf8')
    .replace(/^ {2}"workspaces": \{\n/m, (open) => `${open}    "${PRODUCT_APP}": ${workspace},\n`)
    .replace(
      /^ {2}"packages": \{\n/m,
      (open) => `${open}    "${name}": ["${name}@workspace:${PRODUCT_APP}"],\n`,
    )
  writeFileSync(lockPath, lock)
}

export function createOmittedProduct(source: string, tree: string, env: NodeJS.ProcessEnv) {
  const gitEnv = { ...env }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
  const commit = (message: string) => {
    git(tree, 'add', '-A')
    git(
      tree,
      '-c',
      'user.name=Kit Fixture',
      '-c',
      'user.email=kit-fixture@example.com',
      'commit',
      '--allow-empty',
      '-m',
      message,
    )
    return git(tree, 'rev-parse', 'HEAD')
  }
  const head = git(source, 'rev-parse', 'HEAD')
  // Every hosted producer and the no-install join reproduce the same fixture commits.
  const date = `@${git(source, 'show', '-s', '--format=%ct', head)} +0000`
  gitEnv.GIT_AUTHOR_DATE = date
  gitEnv.GIT_COMMITTER_DATE = date
  git(source, 'clone', '--shared', '--no-checkout', source, tree)
  git(tree, 'switch', '--detach', head)
  git(tree, 'remote', 'set-url', 'origin', `https://github.com/${env.GITHUB_REPOSITORY}.git`)
  // The proof omits exactly the shipped allowlist, so no App joins it unproven (ADR-0027 D2).
  const apps = parseKitRoster(readFileSync(join(tree, ZONES_FILE), 'utf8')).omittable
  if (!apps.length) throw new Error(`${ZONES_FILE}: omittable_apps is empty; nothing to prove`)
  declareOmission(tree, head, apps)
  addPartitionedProductApp(tree)
  // This Product carries the inherited CI only; its own workflow list is empty.
  writeFileSync(join(tree, 'config/product/deploy-gate.json'), '{ "workflows": [] }\n')
  const stackPath = join(tree, '.dev/stack.yml')
  const stack = readFileSync(stackPath, 'utf8')
    .replace(/^name: .+$/m, 'name: example-product')
    .replace(/^ {2}component: .+$/m, '  component: example-product')
    .replace(/^ {2}path: apps\/example-api$/m, `  path: ${PRODUCT_APP}`)
    .replace(/^frontend:\n(?:^ .*\n)+/m, 'frontend: null\n')
  // The stack contract names the Product backend this fixture enrolls.
  writeFileSync(stackPath, stack)
  return commit('test: omit the omittable Kit Apps in a Product')
}
