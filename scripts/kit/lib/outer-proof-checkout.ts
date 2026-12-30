import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { productProbeBatches } from '../root-gate-product-contract.ts'
import {
  productContractToolingTasks,
  productPushToolingTasks,
} from '../root-gate-product-probes.ts'
import { localTogether, runTogether } from '../root-gate-tasks.ts'
import { parseKitRoster, ZONES_FILE } from './kit-apps.ts'
import { stageProductProjection } from './kit-only.ts'
import { declareOmission } from './omission-fixture.ts'

export const PRODUCT_APP = 'apps/example-product-alerts'
const ALERTS_CONFIG = 'config/product/production-alerts.json'
const SLACK_CHANNEL = 'C000000002'

export async function verifyAlertsUpload(tree: string) {
  // Check Wrangler's actual upload, not its binding summary or the source config alone.
  const upload = readFileSync(join(tree, PRODUCT_APP, 'dist/upload.multipart'))
  const end = upload.indexOf('\r\n')
  const boundary = end > 2 && end <= 72 && upload.toString('ascii', 0, end).match(/^--([-\w]+)$/)
  if (!boundary) throw new Error('Product alerts dry build did not emit a multipart upload')
  const form = await new Response(upload, {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary[1]}` },
  }).formData()
  const metadata = form.get('metadata')
  if (typeof metadata !== 'string')
    throw new Error('Product alerts dry build did not emit Worker metadata')
  const { main_module, bindings } = JSON.parse(metadata) as {
    main_module?: string
    bindings?: { name: string; type: string; text?: string }[]
  }
  const module = main_module && form.get(main_module)
  if (!(module instanceof File) || module.size === 0)
    throw new Error('Product alerts dry build did not emit its Worker module')

  const config = JSON.stringify(JSON.parse(readFileSync(join(tree, ALERTS_CONFIG), 'utf8')))
  for (const [expectedName, expectedText] of [
    ['PRODUCTION_ALERTS_CONFIG', config],
    ['SLACK_CHANNEL_BUGS_ALERT', SLACK_CHANNEL],
  ]) {
    if (
      !bindings?.some(
        ({ name, type, text }) =>
          name === expectedName && type === 'plain_text' && text === expectedText,
      )
    ) {
      throw new Error(`Product alerts upload does not contain its expected ${expectedName} string`)
    }
  }
}

// ADR-0027 D5 and ADR-0028 D1: the replacement partition actually composes the Package
// without a Kit App. The lock additions reuse already-pinned dependency resolutions.
function addPartitionedProductApp(tree: string) {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(tree, path)), { recursive: true })
    writeFileSync(join(tree, path), text)
  }
  const name = PRODUCT_APP.slice('apps/'.length)
  const dependencies = { '@kit/production-alerts': 'workspace:*' }
  const devDependencies = { vitest: '^5.1.2', wrangler: '^4.169.0' }
  const manifest = {
    name,
    private: true,
    type: 'module',
    scripts: {
      typecheck: 'bun check --no-script --no-pretty -p tsconfig.json',
      test: 'vitest run',
      'test:coverage': 'vitest run --coverage',
      build:
        'config=$(cd ../.. && bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/production-alerts-config.ts) && ' +
        'WRANGLER_HIDE_BANNER=true wrangler deploy --dry-run --no-autoconfig --config wrangler.toml --outdir=dist --outfile=dist/upload.multipart --var "PRODUCTION_ALERTS_CONFIG:$config"',
    },
    dependencies,
    devDependencies,
  }
  put(`${PRODUCT_APP}/package.json`, `${JSON.stringify(manifest, null, 2)}\n`)
  put(
    `${PRODUCT_APP}/tsconfig.json`,
    [
      '{',
      '  "extends": "../../packages/config/tsconfig.base.json",',
      '  "compilerOptions": { "noEmit": true },',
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
      "import { ciMaxWorkers } from '../../packages/config/vitest-workers.mts'",
      '',
      'export default defineConfig({',
      '  test: {',
      '    maxWorkers: ciMaxWorkers,',
      "    include: ['src/**/*.test.ts'],",
      // Root refuses an App without a positive floor on a measured metric (ADR-0024 D2).
      `    coverage: makeCoverage('${name}', { lines: 100 }),`,
      '  },',
      '})',
      '',
    ].join('\n'),
  )
  put(
    `${PRODUCT_APP}/src/index.ts`,
    `import { scheduled as runScheduled } from '@kit/production-alerts'

const scheduled: typeof runScheduled = (controller, env) => runScheduled(controller, env)

export default { scheduled }
`,
  )
  put(
    `${PRODUCT_APP}/wrangler.toml`,
    `name = "${name}"
main = "src/index.ts"
compatibility_date = "2026-07-01"
workers_dev = false
preview_urls = false
send_metrics = false

[observability]
enabled = false

[vars]
SLACK_CHANNEL_BUGS_ALERT = "${SLACK_CHANNEL}"

# The fixture only bundles; it never registers this trigger.
[triggers]
crons = ["*/15 * * * *"]
`,
  )
  put(
    ALERTS_CONFIG,
    `${JSON.stringify(
      {
        targets: {
          workers: [{ name: 'fixture-product-api', label: 'Fixture Product API' }],
          databases: [{ id: '00000000-0000-0000-0000-000000000002', label: 'Fixture Product DB' }],
        },
        thresholds: { http5xx: 1 },
      },
      null,
      2,
    )}\n`,
  )
  put(
    `${PRODUCT_APP}/src/test/provider.ts`,
    `import { afterEach, vi } from 'vitest'
import config from '../../../../${ALERTS_CONFIG}'
import worker from '../index'

export const heartbeat = 'https://monitor.example.invalid/product-proof'
export const slack = 'https://slack.com/api/chat.postMessage'
export const slackChannel = '${SLACK_CHANNEL}'
export const sql = 'https://api.cloudflare.com/client/v4/analytics/sql'
const scheduledTime = Date.parse('2026-03-10T12:00:00Z')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

export function invoke(reply: (request: Request) => Response | Promise<Response>) {
  const requests: Request[] = []
  vi.spyOn(Date, 'now').mockReturnValue(scheduledTime)
  vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
    const request = new Request(...args)
    requests.push(request)
    return reply(request)
  })
  const env = {
    PRODUCTION_ALERTS_CONFIG: JSON.stringify(config),
    PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'b'.repeat(32),
    PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'cf'].join(':'),
    PRODUCTION_ALERTS_HEARTBEAT_URL: heartbeat,
    SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
    SLACK_CHANNEL_BUGS_ALERT: slackChannel,
  }
  return { requests, result: worker.scheduled({ scheduledTime }, env) }
}
`,
  )
  put(
    `${PRODUCT_APP}/src/alert.test.ts`,
    `import { expect, test } from 'vitest'
import { heartbeat, invoke, slack, slackChannel, sql } from './test/provider'

test('the Product Worker posts a configured breach before its completion signal', async () => {
  const { requests, result } = invoke(async (request) => {
    if (request.url === sql) {
      const { params } = (await request.json()) as { params: Record<string, string> }
      const data = params.invocationType ? [{ scriptName: 'fixture-product-api', count: 1 }] : []
      return Response.json({ data, rows: data.length })
    }
    if (request.url === slack) return Response.json({ ok: true })
    if (request.url === heartbeat) return new Response(null, { status: 204 })
    throw new Error('unexpected fixture request')
  })
  await result
  expect(requests.map(({ url }) => url)).toEqual([sql, sql, sql, sql, slack, heartbeat])
  expect(await requests[4].json()).toMatchObject({
    channel: slackChannel,
    text: expect.stringContaining('Fixture Product API: 1 HTTP 5xx'),
  })
  expect(requests[5]).toMatchObject({ method: 'POST', body: null })
})
`,
  )
  put(
    `${PRODUCT_APP}/src/read-failure.test.ts`,
    `import { expect, test } from 'vitest'
import { invoke, sql } from './test/provider'

test('the Product Worker fails an incomplete evaluation without signaling completion', async () => {
  const { requests, result } = invoke(() => new Response(null, { status: 503 }))
  await expect(result).rejects.toThrow('Production alerts evaluation failed')
  expect(requests.map(({ url }) => url)).toEqual([sql, sql, sql, sql])
})
`,
  )
  put('config/product/coverage-order.txt', `high ${PRODUCT_APP}\n`)
  put('config/product/coverage-partitions.txt', `${PRODUCT_APP} 2\n`)
  const lockPath = join(tree, 'bun.lock')
  const workspace = JSON.stringify({ name, dependencies, devDependencies })
  const lock = readFileSync(lockPath, 'utf8')
    .replace(/^ {2}"workspaces": \{\n/m, (open) => `${open}    "${PRODUCT_APP}": ${workspace},\n`)
    .replace(
      /^ {2}"packages": \{\n/m,
      (open) => `${open}    "${name}": ["${name}@workspace:${PRODUCT_APP}"],\n`,
    )
  writeFileSync(lockPath, lock)
}

/** Runs one Tooling shard's half of the pre-push suites that the contract batches leave out. */
export async function passesOptionalSuites(tree: string, shard: number, env: NodeJS.ProcessEnv) {
  const contract = new Set(productContractToolingTasks)
  const optional = productPushToolingTasks.filter((task) => !contract.has(task))
  const batch = productProbeBatches(optional)[shard - 1]
  return (await runTogether(tree, batch, localTogether, env)).code === 0
}

export function createOmittedProduct(source: string, tree: string, env: NodeJS.ProcessEnv) {
  const gitEnv = { ...env }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: 'pipe' }).trim()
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
  // Inherited clean Kit only. Later Product edits must not land in the source checkout.
  stageProductProjection(tree, head, gitEnv)
  git(tree, 'remote', 'set-url', 'origin', `https://github.com/${env.GITHUB_REPOSITORY}.git`)
  const { apps, omittable } = parseKitRoster(readFileSync(join(tree, ZONES_FILE), 'utf8'))
  // ADR-0028 D1 requires the Product proof to run with no Kit Apps carried.
  if (!apps.length) throw new Error(`${ZONES_FILE}: no Kit Apps in the full omission proof`)
  if (apps.length !== omittable.length) {
    const carried = apps.filter((app) => !omittable.includes(app))
    throw new Error(
      `${ZONES_FILE}: full omission proof would carry Kit Apps: ${carried.join(', ')}`,
    )
  }
  declareOmission(tree, head, omittable)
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
