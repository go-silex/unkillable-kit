import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tempDir, write } from './self-test'
import { workflowValue as evaluate, type Step } from './workflow-expressions'

const ROOT = resolve(import.meta.dirname, '../../..')
const WORKFLOW = '.github/workflows/e2e.yml'
const ZONES = 'config/kit/zero-edit-zones.json'
export const RUNNER = 'scripts/kit/e2e-ci.ts'

/** The runner and a stand-in journey module, in a tree of their own. */
export function copyRunner(tree: string, journeys = '') {
  write(tree, RUNNER, readFileSync(join(ROOT, RUNNER)))
  write(tree, 'apps/example-web/scripts/e2e-design-system.ts', journeys)
}

/** The root command alone: the caller's servers on non-default ports, not ready at first. */
export async function testE2eJourneysOnly(): Promise<void> {
  const tree = tempDir('kit-e2e-journeys-')
  let probes = 0
  const api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/health': () => new Response('', { status: ++probes === 1 ? 503 : 200 }) },
    fetch: () => new Response('', { status: 404 }),
  })
  const web = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    routes: { '/': () => new Response('ok') },
    fetch: () => new Response('', { status: 404 }),
  })
  try {
    copyRunner(tree, "console.log('journeys', process.env.E2E_API_URL, process.env.E2E_BASE_URL)\n")
    const child = Bun.spawn([process.execPath, '--no-env-file', 'run', RUNNER, '--journeys-only'], {
      cwd: tree,
      timeout: 15_000,
      stderr: 'pipe',
      env: {
        ...process.env,
        E2E_API_PORT: String(api.port),
        E2E_WEB_PORT: String(web.port),
        E2E_API_URL: undefined,
        E2E_BASE_URL: undefined,
      },
    })
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    assert.equal(status, 0, stderr)
    assert.ok(
      stdout.includes(`journeys http://127.0.0.1:${api.port} http://127.0.0.1:${web.port}\n`),
      stdout,
    )
    assert.equal(probes, 2, 'waits past the unready answer')
  } finally {
    api.stop(true)
    web.stop(true)
    rmSync(tree, { recursive: true, force: true })
  }
}

type Job = {
  if?: string
  needs?: string
  outputs?: Record<string, string>
  steps: Pick<Step, 'id' | 'name' | 'run' | 'with'>[]
}

type Triggers = {
  push: unknown
  pull_request: { types: string[]; branches: string[]; paths: string[] }
  workflow_dispatch: unknown
}

/** Ready PRs to `main` are filtered by path; push and dispatch stay unfiltered. */
function assertTriggers({ pull_request: { paths, ...ready }, ...unfiltered }: Triggers): void {
  assert.deepEqual(unfiltered, { push: { branches: ['main'] }, workflow_dispatch: {} })
  assert.deepEqual(ready, {
    types: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
    branches: ['main'],
  })

  // Plain names and `dir/**` only, where Bun.Glob agrees with GitHub's filter patterns.
  const globs = paths.map((pattern) => new Bun.Glob(pattern))
  const selects = (...changed: string[]) =>
    changed.some((file) => globs.some((glob) => glob.match(file)))
  const web = 'apps/example-web/src/main.tsx'
  const outside = ['docs/kit/testing.md', 'scripts/kit/smoke-quickstart.ts']
  for (const file of [
    web,
    'apps/example-api/src/index.ts',
    'packages/core/src/civil-date.ts',
    'bun.lock',
    WORKFLOW,
    RUNNER,
  ]) {
    assert.ok(selects(file), file)
  }
  for (const file of [...outside, '.github/workflows/ci.yml', 'apps/acme-web/src/main.tsx']) {
    assert.ok(!selects(file), file)
  }
  assert.ok(selects(...outside, web), 'mixed change')
}

export function testE2eWorkflow(): void {
  const {
    jobs,
    name: producer,
    on,
  } = Bun.YAML.parse(readFileSync(join(ROOT, WORKFLOW), 'utf8')) as {
    jobs: Record<string, Job>
    name: string
    on: Triggers
  }
  assertTriggers(on)

  // A renamed producer would otherwise stop waking `merge-on-green` without any failure.
  const merge = Bun.YAML.parse(
    readFileSync(join(ROOT, '.github/workflows/merge-on-green.yml'), 'utf8'),
  ) as { on: { workflow_run: { workflows: string[] } } }
  assert.ok(
    merge.on.workflow_run.workflows.includes(producer),
    `merge-on-green never wakes on ${producer}`,
  )

  const { browser, identity, quickstart, ...unguarded } = jobs
  assert.deepEqual(unguarded, {}, 'every job waits for the draft guard of `identity`')
  assert.equal(browser.needs, 'identity')
  assert.equal(quickstart.needs, 'identity')
  const identityIf = identity.if
  const classify = identity.steps.find((step) => step.id === 'tree')?.run
  const modeOutput = identity.outputs?.mode
  const browserIf = browser.if
  const quickstartIf = quickstart.if
  const lockedVersion = browser.steps.find((step) => step.id === 'playwright')?.run
  const cacheKey = browser.steps.find((step) => step.with?.path === '~/.cache/ms-playwright')?.with
    ?.key
  assert.ok(identityIf && classify && modeOutput && browserIf && quickstartIf)
  assert.ok(lockedVersion && cacheKey)
  const draft = { event_name: 'pull_request', event: { pull_request: { draft: true } } }
  assert.equal(evaluate(identityIf, { github: draft }), 'false', 'a draft gets no runner')
  const launches = [
    [quickstart, 'Run README quickstart', 'smoke-quickstart.ts'],
    [browser, 'Run Chromium journeys', 'e2e-ci.ts'],
  ] as const
  const zones = JSON.parse(readFileSync(join(ROOT, ZONES), 'utf8')) as {
    kit_origin_allowlist: string[]
    inheritance_file: string
  }
  const checkout = tempDir('kit-e2e-workflow-')
  try {
    for (const path of [
      ZONES,
      'config/kit/bunfig.gates.toml',
      'scripts/kit/resolve-tree-identity.ts',
    ]) {
      cpSync(join(ROOT, path), join(checkout, path))
    }
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    )
    const output = join(checkout, 'output')
    function run(script: string, repo: string, extra: Record<string, string> = {}) {
      writeFileSync(output, '')
      return spawnSync('bash', ['-c', script], {
        cwd: checkout,
        encoding: 'utf8',
        timeout: 5000,
        env: { ...env, GITHUB_REPOSITORY: repo, GITHUB_OUTPUT: output, ...extra },
      })
    }
    function outputs() {
      return Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      ) as Record<string, string>
    }
    const schedule = (repo: string, event: string) => {
      const github = { event_name: event, event: { pull_request: { draft: false } } }
      assert.equal(evaluate(identityIf, { github }), 'true', event)
      const result = run(classify, repo)
      assert.equal(result.status, 0, result.stderr)
      const mode = evaluate(modeOutput, { steps: { tree: { outputs: outputs() } } })
      const context = { github, needs: { identity: { outputs: { mode } } } }
      return {
        browser: evaluate(browserIf, context) === 'true',
        quickstart: evaluate(quickstartIf, context) === 'true',
      }
    }

    const kit = zones.kit_origin_allowlist[0]
    const product = 'example/product-fixture'
    const events = ['push', 'workflow_dispatch', 'pull_request']
    for (const event of events) {
      const quickstarts = event !== 'pull_request'
      assert.deepEqual(schedule(kit, event), { browser: true, quickstart: quickstarts })
    }
    const unknown = run(classify, product)
    assert.equal(unknown.status, 1, 'an unclassified checkout fails closed')
    assert.equal(readFileSync(output, 'utf8'), '')

    // Steps reach their entry point without root scripts, tree dotenv or tree Bun config.
    writeFileSync(join(checkout, '.env'), 'TREE_DOTENV=loaded\n')
    writeFileSync(join(checkout, 'bunfig.toml'), 'preload = ["./missing-preload.ts"]\n')
    for (const [job, name, file] of launches) {
      // Stubbed here: this self-test never runs the live entry points.
      const entry = join('scripts/kit', file)
      assert.ok(existsSync(join(ROOT, entry)), `missing entry point: ${entry}`)
      const command = job.steps.find((step) => step.name === name)?.run
      assert.ok(command, `missing workflow step: ${name}`)
      writeFileSync(
        join(checkout, entry),
        `console.log(${JSON.stringify(entry)}, process.cwd(), process.env.TREE_DOTENV)
process.exit(Number(process.env.FIXTURE_EXIT))
`,
      )
      for (const status of [0, 23]) {
        const result = run(command, kit, { FIXTURE_EXIT: String(status) })
        assert.equal(result.status, status, `${name}: ${result.stderr}`)
        assert.equal(result.stdout.trim(), `${entry} ${checkout} undefined`)
      }
    }
    for (const file of ['.env', 'bunfig.toml']) rmSync(join(checkout, file))

    // No browser, App files, or dependency install in this Product checkout.
    const marker = join(checkout, zones.inheritance_file)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, JSON.stringify({ upstreamCommit: '1'.repeat(40) }))
    for (const event of events) {
      assert.deepEqual(schedule(product, event), { browser: false, quickstart: false })
    }
    assert.equal(run(classify, kit).status, 1, 'a Kit identity with Product markers fails closed')

    for (const version of ['1.2.3', '1.2.4']) {
      writeFileSync(
        join(checkout, 'bun.lock'),
        `{"packages":{"playwright-core":["playwright-core@${version}"],},}`,
      )
      const result = run(lockedVersion, kit)
      assert.equal(result.status, 0, result.stderr)
      const key: string = cacheKey.replace(/\$\{\{.+?\}\}/g, (expression) =>
        evaluate(expression, {
          runner: { os: 'Linux', arch: 'X64' },
          steps: { playwright: { outputs: outputs() } },
        }),
      )
      assert.ok(key.endsWith(`-${version}`), `cache key must identify locked version: ${key}`)
    }
  } finally {
    rmSync(checkout, { recursive: true, force: true })
  }
  console.log('ok - E2E workflow selection, Kit-only launches and versioned Chromium cache')
}
