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
    const original = { sequence: { shuffle: { files: false, tests: true }, seed: 1 } }
    applySharedOptions(original, 42)
    assert.deepEqual(original, {
      isolate: false,
      unstubEnvs: true,
      unstubGlobals: true,
      sequence: { shuffle: { files: true, tests: false }, seed: 42 },
    })
    const projects = [{ config: { environment: 'node', setupFiles: ['product-setup.ts'] } }]
    configureSharedProjects(projects, 'apps/acme-api')
    assert.equal(projects[0].config.setupFiles[0], 'product-setup.ts')
    assert.match(projects[0].config.setupFiles[1], /root-gate-coverage-shared-setup\.ts$/)
    assert.throws(
      () =>
        configureSharedProjects(
          [{ config: { environment: 'happy-dom', setupFiles: [] } }],
          'apps/acme-api',
        ),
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
        join(ROOT, 'apps/example-api/node_modules'),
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
      symlinkSync(join(ROOT, 'apps/example-api/node_modules'), join(app, 'node_modules'))
      put(
        fixture,
        'apps/acme-api/package.json',
        '{"type":"module","scripts":{"test:coverage":"vitest run --coverage"}}',
      )
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
import { BaseSequencer } from 'vitest/node'
class WrongSequencer extends BaseSequencer { async sort() { throw new Error('unshuffled sequencer used') } }
export default defineConfig({ test: { sequence: { sequencer: WrongSequencer, hooks: 'list' }, maxWorkers: 1, setupFiles: ['./original.ts'], coverage: { provider: 'v8', include: ['src/value.ts'], reportsDirectory: '../../coverage/acme-api', reporter: ['json-summary'], thresholds: { lines: 1 } } } })`,
      )
      put(fixture, 'apps/acme-api/original.ts', 'globalThis.productSetup = true')
      put(fixture, 'apps/acme-api/src/value.ts', 'export const value = 1')
      for (const file of ['one', 'two'])
        put(
          fixture,
          `apps/acme-api/src/${file}.test.ts`,
          `import { test, expect, vi, afterAll, beforeAll } from 'vitest'
import { value } from './value'
beforeAll(() => () => vi.useFakeTimers())
afterAll(() => vi.useFakeTimers())
test('${file}', () => { expect(globalThis.productSetup).toBe(true); expect(vi.isFakeTimers()).toBe(false); expect(value).toBe(1); vi.useFakeTimers() })`,
        )
      const invoke = () =>
        spawnSync(
          'node',
          [
            join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'),
            'apps/acme-api',
            '--kit-shared-seed=42',
          ],
          { cwd: app, env, encoding: 'utf8' },
        )
      const good = invoke()
      assert.equal(good.status, 0, `${good.stdout}\n${good.stderr}`)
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
      for (const index of [1, 2]) {
        if (index === 2)
          put(
            fixture,
            'config/product/coverage-file-weights.json',
            '{"apps/acme-api":{"src/one.test.ts":10,"src/two.test.ts":20}}',
          )
        const dir = join(raw, `coverage-raw-123-1-apps__acme-api-${index}-of-2`)
        runPart(fixture, 'apps/acme-api', index, 2, dir, bound)
        const part = JSON.parse(readFileSync(join(dir, `part-${index}-2.json`), 'utf8'))
        assert.equal(part.isolation, 'shared')
        assert.equal(part.seed, coverageIsolationSeed('123', '1', String(index)))
      }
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
    })
  }
}
