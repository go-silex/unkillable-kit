import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { coverageCommand } from './root-gate-coverage-command'
import {
  applySharedOptions,
  configureSharedProjects,
  coverageIsolationSeed,
} from './root-gate-coverage-isolation'
import { runPart, stageParts } from './root-gate-parts'

type Fixture = {
  test: (name: string, run: () => void) => void
  makeTree: (...extra: string[]) => string
  put: (tree: string, file: string, content: string) => void
  copy: (tree: string, file: string) => void
  check: (tree: string, name: string, code: number, expected?: string, marker?: string) => void
  ROOT: string
  env: NodeJS.ProcessEnv
}

export function isolationTests({ test, makeTree, put, copy, check, ROOT, env }: Fixture): void {
  let tree: string
  const orderFile = 'config/product/coverage-order.txt'
  const partitionsFile = 'config/product/coverage-partitions.txt'
  console.log('== Product isolation declarations ==')
  tree = makeTree('apps/acme-api')
  put(tree, orderFile, 'high apps/acme-api')
  const isolationFile = 'config/product/coverage-isolation.txt'
  put(tree, isolationFile, '# Product opt-in\napps/acme-api shared # comment')
  check(tree, 'shared declaration accepts comments', 0)
  for (const declaration of [
    'apps/acme-api',
    'apps/acme-api shared extra',
    'apps/acme-api isolated',
    'apps/missing shared',
    'apps/example-api shared',
    'packages/auth shared',
    'apps/acme-api shared\napps/acme-api shared',
  ]) {
    put(tree, isolationFile, declaration)
    check(tree, `invalid isolation declaration: ${declaration}`, 1, undefined, isolationFile)
  }
  tree = makeTree()
  put(tree, 'apps/no-coverage/package.json', '{"name":"no-coverage"}')
  put(tree, isolationFile, 'apps/no-coverage shared')
  check(tree, 'App without coverage is refused', 1, undefined, 'not in the coverage bar')
  test('shared options preserve setup and reject other environments', () => {
    const original = {}
    applySharedOptions(original)
    assert.deepEqual(original, { isolate: false, unstubEnvs: true, unstubGlobals: true })
    const project = {
      config: {
        environment: 'node',
        pool: 'forks',
        sequence: { shuffle: false, seed: 42 },
        setupFiles: ['product-setup.ts'],
      },
    }
    configureSharedProjects([project], 'apps/acme-api', project, 42)
    assert.equal(project.config.setupFiles[0], 'product-setup.ts')
    assert.match(project.config.setupFiles[1], /root-gate-coverage-shared-setup\.ts$/)
    const bad = { config: { ...project.config, environment: 'happy-dom' } }
    assert.throws(
      () => configureSharedProjects([bad], 'apps/acme-api', bad, 42),
      /requires the node Vitest environment/,
    )
    assert.equal(coverageIsolationSeed('123', '1', '2'), coverageIsolationSeed('123', '1', '2'))
    assert.notEqual(coverageIsolationSeed('123', '1', '2'), coverageIsolationSeed('123', '2', '2'))
    assert.notEqual(coverageIsolationSeed('123', '1', '2'), coverageIsolationSeed('123', '1', '1'))
  })
  test('commands change only for declared App execution', () => {
    const product = (ws: string) => ws === 'apps/acme-api'
    const ordinary = coverageCommand('apps/acme-api', product, '1/2', '/tmp/blob')
    assert.deepEqual(ordinary, [
      'bunx',
      'vitest',
      'run',
      '--coverage',
      '--shard=1/2',
      '--reporter=default',
      '--reporter=blob',
      '--outputFile.blob=/tmp/blob',
      '--coverage.thresholds.lines=0',
      '--coverage.thresholds.functions=0',
      '--coverage.thresholds.branches=0',
      '--coverage.thresholds.statements=0',
    ])
    const shared = coverageCommand('apps/acme-api', product, '1/2', '/tmp/blob', undefined, 42)
    assert.ok(shared.includes('--kit-shared-seed=42'))
    assert.ok(shared.includes('-'))
    const weighted = coverageCommand(
      'apps/acme-api',
      product,
      '1/2',
      '/tmp/blob',
      { 'a.test.ts': 1 },
      42,
    )
    assert.ok(weighted.includes('config/product/coverage-file-weights.json'))
    assert.ok(weighted.includes('--kit-shared-seed=42'))
    assert.ok(
      coverageCommand('apps/acme-api', product, undefined, undefined, undefined, 42).includes(
        '--kit-shared-seed=42',
      ),
    )
  })
  if (process.argv[2] !== '--consumer-fixture') {
    test('shared manifests bind mode and derived seeds at merge', () => {
      const fixture = makeTree('apps/acme-api')
      put(fixture, orderFile, 'high apps/acme-api')
      put(fixture, isolationFile, 'apps/acme-api shared')
      symlinkSync(
        join(ROOT, 'packages/auth/node_modules'),
        join(fixture, 'apps/acme-api/node_modules'),
      )
      const bound = {
        repository: 'example/test',
        checkoutSha: 'a'.repeat(40),
        runId: '123',
        runAttempt: '1',
        recipeHash: 'b'.repeat(64),
        runnerHash: 'c'.repeat(64),
      }
      const raw = join(fixture, 'raw')
      mkdirSync(raw)
      for (const index of [1, 2]) {
        const dir = join(raw, `coverage-raw-123-1-apps__acme-api-${index}-of-2`)
        mkdirSync(dir)
        const blob = `blob-${index}-2.json`
        writeFileSync(join(dir, blob), '{}')
        writeFileSync(
          join(dir, `part-${index}-2.json`),
          JSON.stringify({
            version: 1,
            kind: 'coverage-part',
            workspace: 'apps/acme-api',
            index,
            count: 2,
            ...bound,
            vitestVersion: '5.1.2',
            isolation: 'shared',
            seed: coverageIsolationSeed('123', '1', String(index)),
            blobSha256: createHash('sha256').update('{}').digest('hex'),
            exitCode: 0,
            complete: true,
          }),
        )
      }
      const stage = () => {
        const dir = mkdtempSync(join(fixture, 'stage-'))
        try {
          return stageParts(fixture, 'apps/acme-api', 2, raw, bound, dir)
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      }
      assert.equal(stage().length, 2)
      const manifest = join(raw, 'coverage-raw-123-1-apps__acme-api-2-of-2/part-2-2.json')
      const original = readFileSync(manifest, 'utf8')
      const changed = JSON.parse(original)
      changed.seed++
      writeFileSync(manifest, JSON.stringify(changed))
      assert.throws(stage, /invalid part manifest/)
      changed.seed--
      changed.isolation = 'isolated'
      writeFileSync(manifest, JSON.stringify(changed))
      assert.throws(stage, /invalid part manifest/)
      writeFileSync(manifest, original)
      put(fixture, isolationFile, '')
      assert.throws(stage, /invalid part manifest/)
    })
    test('shared execution preserves App setup and restores timers between files', () => {
      const fixture = makeTree('apps/acme-api')
      const app = join(fixture, 'apps/acme-api')
      symlinkSync(join(ROOT, 'packages/auth/node_modules'), join(app, 'node_modules'))
      put(
        fixture,
        'apps/acme-api/package.json',
        '{"type":"module","scripts":{"test:coverage":"vitest run --coverage"}}',
      )
      const baseConfig = `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { maxWorkers: 1, setupFiles: ['./original.ts'], coverage: { provider: 'v8', include: ['src/value.ts'], reportsDirectory: '../../coverage/acme-api', reporter: ['json-summary'], thresholds: { lines: 1 } } } })`
      put(fixture, 'apps/acme-api/vitest.config.ts', baseConfig)
      put(
        fixture,
        'apps/acme-api/original.ts',
        `import { aroundAll, vi } from 'vitest'
globalThis.productSetup = true
aroundAll(async (run) => {
  await run()
  vi.stubEnv('KIT_LEAK', 'leaked')
  vi.stubGlobal('kitLeak', 'leaked')
  const spy = Object.assign(() => {}, { kitStub: true })
  if (process.env.KIT_REVERSE === '1') vi.useFakeTimers()
  vi.stubGlobal('setTimeout', spy)
  if (process.env.KIT_REVERSE !== '1') vi.useFakeTimers()
})`,
      )
      put(fixture, 'apps/acme-api/src/value.ts', 'export const value = 1')
      for (const file of ['one', 'two'])
        put(
          fixture,
          `apps/acme-api/src/${file}.test.ts`,
          `import { test, expect, vi } from 'vitest'
import { appendFileSync, existsSync } from 'node:fs'
import { threadId } from 'node:worker_threads'
import { value } from './value'
expect(process.env.KIT_LEAK).toBeUndefined()
expect(globalThis.kitLeak).toBeUndefined()
expect(vi.isFakeTimers()).toBe(false)
expect(globalThis.setTimeout.kitStub).toBeUndefined()
const clock = [setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask, Date, Intl, globalThis.Temporal, performance, performance.now, process.nextTick, process.hrtime, process.hrtime.bigint]
if (globalThis.kitClock) expect(clock).toEqual(globalThis.kitClock)
else globalThis.kitClock = clock
const first = !existsSync('worker-log')
appendFileSync('worker-log', process.pid + ':' + threadId + '\\n')
if (first && process.env.KIT_SKIP_FIRST === '1') {
  vi.stubEnv('KIT_LEAK', 'leaked')
  vi.stubGlobal('kitLeak', 'leaked')
  vi.useFakeTimers()
}
let order = 0
for (const n of [1, 2, 3, 4, 5]) test.skipIf(first && process.env.KIT_SKIP_FIRST === '1')('${file} ' + n, () => { expect(++order).toBe(n); expect(globalThis.productSetup).toBe(true); expect(value).toBe(1) })`,
        )
      const invoke = (skipFirst = false, reverse = false) =>
        spawnSync(
          'node',
          [
            join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'),
            'apps/acme-api',
            '--kit-shared-seed=42',
          ],
          {
            cwd: app,
            env: {
              ...env,
              VITEST_MAX_WORKERS: '1',
              KIT_SKIP_FIRST: skipFirst ? '1' : '0',
              KIT_REVERSE: reverse ? '1' : '0',
            },
            encoding: 'utf8',
          },
        )
      const good = invoke()
      assert.equal(good.status, 0, `${good.stdout}\n${good.stderr}`)
      const workers = readFileSync(join(app, 'worker-log'), 'utf8').trim().split('\n')
      assert.equal(workers.length, 2)
      assert.equal(workers[0], workers[1], 'both files must reuse the same worker')
      rmSync(join(app, 'worker-log'))
      const hooks = invoke(false, true)
      assert.equal(hooks.status, 0, `${hooks.stdout}\n${hooks.stderr}`)
      const hookWorkers = readFileSync(join(app, 'worker-log'), 'utf8').trim().split('\n')
      assert.equal(hookWorkers.length, 2)
      assert.equal(hookWorkers[0], hookWorkers[1])
      rmSync(join(app, 'worker-log'))
      const skipped = invoke(true)
      assert.equal(skipped.status, 0, `${skipped.stdout}\n${skipped.stderr}`)
      rmSync(join(app, 'worker-log'))
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { projects: [{ extends: false, test: { name: 'independent', root: process.cwd(), maxWorkers: 1, setupFiles: ['./original.ts'], unstubEnvs: false, unstubGlobals: false } }], coverage: { provider: 'v8', include: ['src/value.ts'], reportsDirectory: '../../coverage/acme-api', reporter: ['json-summary'], thresholds: { lines: 1 } } } })`,
      )
      const independent = invoke()
      assert.notEqual(independent.status, 0)
      assert.match(independent.stderr, /apps\/acme-api:.*projects/)
      for (const [field, value] of [
        ['pool', "'vmThreads'"],
        ['pool', "'vmForks'"],
        ['sequence.shuffle', 'true'],
        ['sequence.shuffle', '{ files: true, tests: false }'],
        ['sequence.seed', '123'],
        ['sequence.sequencer', 'class Custom {}'],
      ]) {
        const option = field.startsWith('sequence.')
          ? `sequence: { ${field.slice(9)}: ${value} }`
          : `${field}: ${value}`
        put(
          fixture,
          'apps/acme-api/vitest.config.ts',
          `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { ${option} } })`,
        )
        const refused = invoke()
        assert.notEqual(refused.status, 0, field)
        assert.match(refused.stderr, new RegExp(`apps/acme-api:.*${field.replace('.', '\\.')}`))
      }
      put(fixture, 'apps/acme-api/vitest.config.ts', baseConfig)
      for (const script of [
        'scripts/kit/root-gate-coverage-floors.ts',
        'scripts/kit/root-gate-coverage-weighted.ts',
        'scripts/kit/root-gate-coverage-shared-setup.ts',
        'scripts/kit/print-coverage-summary.ts',
      ])
        copy(fixture, script)
      put(
        fixture,
        'package.json',
        JSON.stringify({
          private: true,
          workspaces: ['apps/*', 'packages/*'],
          scripts: {
            'test:coverage':
              'bun --no-env-file --config=config/kit/bunfig.gates.toml run scripts/kit/test-coverage.ts',
          },
        }),
      )
      put(fixture, orderFile, 'high apps/acme-api')
      put(fixture, isolationFile, 'apps/acme-api shared')
      put(fixture, partitionsFile, 'apps/acme-api 2')
      const bound = {
        repository: 'example/test',
        checkoutSha: 'a'.repeat(40),
        runId: '123',
        runAttempt: '1',
        recipeHash: 'b'.repeat(64),
        runnerHash: 'c'.repeat(64),
      }
      const raw = join(fixture, 'part-raw')
      mkdirSync(raw)
      function verifyPart(index: number, expected: RegExp, other: RegExp) {
        const dir = join(raw, `coverage-raw-123-1-apps__acme-api-${index}-of-2`)
        runPart(fixture, 'apps/acme-api', index, 2, dir, bound)
        const part = JSON.parse(readFileSync(join(dir, `part-${index}-2.json`), 'utf8'))
        assert.equal(part.isolation, 'shared')
        assert.equal(part.seed, coverageIsolationSeed('123', '1', String(index)))
        const blobText = readFileSync(join(dir, `blob-${index}-2.json`), 'utf8')
        assert.match(blobText, expected)
        assert.doesNotMatch(blobText, other)
      }
      verifyPart(1, /src\/one\.test\.ts/, /src\/two\.test\.ts/)
      put(
        fixture,
        'config/product/coverage-file-weights.json',
        '{"apps/acme-api":{"src/one.test.ts":20,"src/two.test.ts":10}}',
      )
      verifyPart(2, /src\/two\.test\.ts/, /src\/one\.test\.ts/)
      const staged = mkdtempSync(join(fixture, 'staged-'))
      assert.equal(stageParts(fixture, 'apps/acme-api', 2, raw, bound, staged).length, 2)
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { environment: 'happy-dom' } })`,
      )
      const rejected = invoke()
      assert.notEqual(rejected.status, 0)
      assert.match(rejected.stderr, /requires the node Vitest environment/)
      put(fixture, 'apps/acme-api/custom-runner.ts', 'throw new Error("custom runner executed")')
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { runner: './custom-runner.ts' } })`,
      )
      const customRunner = invoke()
      assert.notEqual(customRunner.status, 0)
      assert.match(
        customRunner.stderr,
        /apps\/acme-api:.*remove the shared declaration or the custom runner/,
      )
      assert.doesNotMatch(customRunner.stderr + customRunner.stdout, /custom runner executed/)
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { maxWorkers: 1, setupFiles: ['./original.ts'], coverage: { provider: 'v8', include: ['src/value.ts'], thresholds: { lines: 1 } } } })`,
      )
      put(
        fixture,
        'apps/acme-api/src/one.test.ts',
        `// @vitest-environment happy-dom
import { test } from 'vitest'
test('must not execute', () => { throw new Error('DOM test executed') })`,
      )
      const fileOverride = invoke()
      assert.notEqual(fileOverride.status, 0)
      assert.match(
        fileOverride.stderr + fileOverride.stdout,
        /requires the node Vitest environment/,
      )
      assert.doesNotMatch(fileOverride.stderr + fileOverride.stdout, /DOM test executed/)
      const partOverride = spawnSync(
        'node',
        [
          join(ROOT, 'scripts/kit/root-gate-coverage-weighted.ts'),
          '-',
          'apps/acme-api',
          '--kit-shared-seed=42',
          '--coverage',
          '--shard=1/1',
        ],
        { cwd: app, env: { ...env, VITEST_MAX_WORKERS: '1' }, encoding: 'utf8' },
      )
      assert.notEqual(partOverride.status, 0)
      assert.match(
        partOverride.stderr + partOverride.stdout,
        /requires the node Vitest environment/,
      )
      assert.doesNotMatch(partOverride.stderr + partOverride.stdout, /DOM test executed/)
    })
  }
}
