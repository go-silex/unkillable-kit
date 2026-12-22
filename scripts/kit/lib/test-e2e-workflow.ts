import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'

const ROOT = resolve(import.meta.dirname, '../../..')
const WORKFLOW = '.github/workflows/e2e.yml'
const ZONES = 'config/kit/zero-edit-zones.json'

type Job = {
  if?: string
  needs?: string
  outputs?: Record<string, string>
  steps: { id?: string; name?: string; run?: string; with?: Record<string, string> }[]
}
type Context = { [key: string]: string | Context }

function dictionary(context: Context): data.Dictionary {
  return new data.Dictionary(
    ...Object.entries(context).map(([key, value]) => ({
      key,
      value: typeof value === 'string' ? new data.StringData(value) : dictionary(value),
    })),
  )
}

function evaluate(expression: string, context: Context): string {
  const body = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '')
  const ast = new Parser(new Lexer(body).lex().tokens, Object.keys(context), []).parse()
  return new Evaluator(ast, dictionary(context)).evaluate().coerceString()
}

export function testE2eWorkflow(): void {
  const { jobs, on } = Bun.YAML.parse(readFileSync(join(ROOT, WORKFLOW), 'utf8')) as {
    jobs: Record<string, Job>
    on: unknown
  }
  assert.deepEqual(on, { push: { branches: ['main'] }, workflow_dispatch: {} })
  const { browser, identity, quickstart } = jobs
  assert.equal(browser.needs, 'identity')
  assert.equal(quickstart.needs, 'identity')
  const classify = identity.steps.find((step) => step.id === 'tree')?.run
  const modeOutput = identity.outputs?.mode
  const browserIf = browser.if
  const quickstartIf = quickstart.if
  const lockedVersion = browser.steps.find((step) => step.id === 'playwright')?.run
  const cacheKey = browser.steps.find((step) => step.with?.path === '~/.cache/ms-playwright')?.with
    ?.key
  assert.ok(classify && modeOutput && browserIf && quickstartIf && lockedVersion && cacheKey)
  const launches = [
    [quickstart, 'Run README quickstart', 'smoke-quickstart.ts'],
    [browser, 'Run Chromium journeys', 'e2e-ci.ts'],
  ] as const
  const zones = JSON.parse(readFileSync(join(ROOT, ZONES), 'utf8')) as {
    kit_origin_allowlist: string[]
    inheritance_file: string
  }
  const checkout = mkdtempSync(join(tmpdir(), 'kit-e2e-workflow-'))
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
      const result = run(classify, repo)
      assert.equal(result.status, 0, result.stderr)
      const mode = evaluate(modeOutput, { steps: { tree: { outputs: outputs() } } })
      const context = { github: { event_name: event }, needs: { identity: { outputs: { mode } } } }
      return {
        browser: evaluate(browserIf, context) === 'true',
        quickstart: evaluate(quickstartIf, context) === 'true',
      }
    }

    const kit = zones.kit_origin_allowlist[0]
    const product = 'example/product-fixture'
    assert.deepEqual(schedule(kit, 'push'), { browser: false, quickstart: true })
    assert.deepEqual(schedule(kit, 'workflow_dispatch'), { browser: true, quickstart: true })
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
        assert.equal(result.stdout.trim(), `${entry} ${realpathSync(checkout)} undefined`)
      }
    }
    for (const file of ['.env', 'bunfig.toml']) rmSync(join(checkout, file))

    // No browser, App files, or dependency install in this Product checkout.
    const marker = join(checkout, zones.inheritance_file)
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, JSON.stringify({ upstreamCommit: '1'.repeat(40) }))
    for (const event of ['push', 'workflow_dispatch']) {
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
  console.log('ok - Kit-only E2E workflow selection, launches and versioned Chromium cache')
}
