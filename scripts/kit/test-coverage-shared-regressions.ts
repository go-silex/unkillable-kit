import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'

type Fixture = {
  test: (name: string, run: () => void) => void
  makeTree: (...extra: string[]) => string
  put: (tree: string, file: string, content: string) => void
  ROOT: string
  env: NodeJS.ProcessEnv
}

export function sharedRegressionTests({ test, makeTree, put, ROOT, env }: Fixture): void {
  const makeApp = () => {
    const fixture = makeTree('apps/acme-api')
    const app = join(fixture, 'apps/acme-api')
    symlinkSync(join(ROOT, 'packages/auth/node_modules'), join(app, 'node_modules'))
    put(fixture, 'apps/acme-api/package.json', '{"type":"module"}')
    put(fixture, 'apps/acme-api/src/value.ts', 'export const value = 1')
    return { fixture, app }
  }
  const invoke = (app: string) =>
    spawnSync(
      'node',
      [
        join(ROOT, 'scripts/kit/root-gate-coverage-floors.ts'),
        'apps/acme-api',
        '--kit-shared-seed=42',
        '--maxWorkers=2',
      ],
      {
        cwd: app,
        env: { ...env, VITEST_MAX_WORKERS: '2' },
        encoding: 'utf8',
      },
    )
  for (const pool of ['threads', 'forks']) {
    test(`shared clock snapshot survives setup re-evaluation in ${pool} workers`, () => {
      const { fixture, app } = makeApp()
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { pool: '${pool}', minWorkers: 2, maxWorkers: 2, sequence: { setupFiles: 'list' }, setupFiles: ['./original.ts'], coverage: { provider: 'v8', include: ['src/value.ts'], reportsDirectory: '../../coverage/acme-api', reporter: ['json-summary'], thresholds: { lines: 1 } } } })`,
      )
      put(
        fixture,
        'apps/acme-api/original.ts',
        `import { vi } from 'vitest'
import { appendFileSync } from 'node:fs'
import { threadId } from 'node:worker_threads'
import { setTimeout as nativeTimeout } from 'node:timers'
if (setTimeout !== nativeTimeout) throw new Error('fake clock leaked into Product setup')
appendFileSync('worker-log', process.pid + ':' + threadId + '\\n')
vi.useFakeTimers()`,
      )
      for (let i = 0; i < 8; i++)
        put(
          fixture,
          `apps/acme-api/src/${i}.test.ts`,
          `import { test, expect } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import { value } from './value'
test('value', async () => { await sleep(40); expect(value).toBe(1) })`,
        )
      const result = invoke(app)
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
      const counts = new Map<string, number>()
      for (const worker of readFileSync(join(app, 'worker-log'), 'utf8').trim().split('\n'))
        counts.set(worker, (counts.get(worker) ?? 0) + 1)
      assert.equal(counts.size, 2, JSON.stringify([...counts]))
      assert.ok(
        [...counts.values()].every((count) => count >= 3),
        JSON.stringify([...counts]),
      )
    })
  }
  for (const hook of ['configResolved', 'configureVitest']) {
    test(`shared coverage refuses isolate changes in ${hook}`, () => {
      const { fixture, app } = makeApp()
      const mutation =
        hook === 'configResolved'
          ? 'config.test.isolate = true'
          : 'config.project.config.isolate = true'
      put(
        fixture,
        'apps/acme-api/vitest.config.ts',
        `import { defineConfig } from 'vitest/config'
export default defineConfig({ plugins: [{ name: 'override-isolation', ${hook}(config) { ${mutation} } }], test: { coverage: { provider: 'v8', include: ['src/value.ts'] } } })`,
      )
      put(
        fixture,
        'apps/acme-api/src/value.test.ts',
        `import { test } from 'vitest'
import { appendFileSync } from 'node:fs'
test('must not run', () => { appendFileSync('executed', 'yes') })`,
      )
      const result = invoke(app)
      assert.notEqual(result.status, 0)
      assert.match(result.stderr + result.stdout, /apps\/acme-api:.*isolate/)
      assert.equal(existsSync(join(app, 'executed')), false)
    })
  }
}
