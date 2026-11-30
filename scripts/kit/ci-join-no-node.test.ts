import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { toolingShardTasks } from './root-gate-tooling'

const source = resolve(import.meta.dirname, '../..')
const productApp = 'apps/gate-product-api'
type Step = { id?: string; name?: string; run?: string; uses?: string }
const { jobs } = Bun.YAML.parse(readFileSync(join(source, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<'ci' | 'coverage-plan', { steps: Step[] }>
}
const planSteps = jobs['coverage-plan'].steps
const steps = jobs.ci.steps
assert.ok(
  !steps.some(({ uses }) => uses?.startsWith('actions/setup-node@')),
  'the final ci job must not set up Node (artifact actions still use the runner runtime)',
)
assert.ok(
  !planSteps.some(({ uses }) => uses?.startsWith('actions/setup-node@')),
  'the coverage plan must not set up Node for the Bun preflight',
)

type Plan = {
  tasks: string[]
  core: string[]
  coverage: string[]
  recipeHash: string
  runnerHash: string
}
type Group = { id: string; workspaces: string[] }
type Parts = { id: string; workspace: string; count: number }
type CheckoutIdentity = { GIT_DIR: string; GIT_WORK_TREE: string; GITHUB_SHA: string }

// No install or producer execution: copy only the inputs to the join and synthesize its downloads.
const root = mkdtempSync(join(tmpdir(), 'ci-join-no-node-'))
const checkout = join(root, 'checkout')
const bin = join(root, 'bin')
const home = join(root, 'home')
const env = {
  PATH: bin,
  HOME: home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: 'kit/ci-join-fixture',
  GITHUB_RUN_ID: '8801',
  GITHUB_RUN_ATTEMPT: '2',
}

function command(args: string[], cwd: string, vars: Record<string, string> = {}) {
  const result = spawnSync(args[0], args.slice(1), {
    cwd,
    env: { ...env, ...vars },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  return result
}

function checked(result: SpawnSyncReturns<string>, label: string) {
  assert.equal(result.status, 0, `${label}:\n${result.stdout}${result.stderr}`)
  return result.stdout.trim()
}

function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

function fixture(): CheckoutIdentity {
  mkdirSync(bin)
  mkdirSync(home)
  symlinkSync(process.execPath, join(bin, 'bun'))
  for (const name of ['bash', 'dirname', 'git', 'ln', 'mkdir', 'sh']) {
    const executable = Bun.which(name)
    assert.ok(executable, `${name} is required for the CI join fixture`)
    symlinkSync(executable, join(bin, name))
  }
  for (const path of [
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'config/kit/bunfig.gates.toml',
    'config/kit/lock-policy.json',
    'config/kit/zero-edit-zones.json',
    'scripts/kit/check-zero-edit-zones.ts',
    'scripts/kit/check-lock-provenance.ts',
    'scripts/kit/check-release-age-excludes.ts',
    'scripts/kit/inheritance-preflight.ts',
    'scripts/kit/lib/jsonc-strict.ts',
    'scripts/kit/lib/kit-apps.ts',
    'scripts/kit/lib/physical-path.ts',
    'scripts/kit/lib/product-dependabot.ts',
    'scripts/kit/resolve-tree-identity.ts',
    'scripts/kit/select-tooling.ts',
    'scripts/kit/test-coverage.ts',
    ...new Bun.Glob('{apps,packages}/*/package.json').scanSync({ cwd: source }),
    ...new Bun.Glob('scripts/kit/lock-provenance/*.ts').scanSync({ cwd: source }),
    ...[...new Bun.Glob('scripts/kit/root-gate*.ts').scanSync({ cwd: source })].filter(
      (path) => !path.endsWith('.test.ts'),
    ),
  ]) {
    const target = join(checkout, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, path), target)
  }
  checked(
    command(
      [
        'bash',
        '-ec',
        'for name in node nodejs npx node-gyp; do ! command -v "$name" || exit 1; done',
      ],
      checkout,
    ),
    'Node, npx and node-gyp must be absent from the isolated PATH',
  )
  // The fixture borrows only the source checkout's Git identity; it never writes Git metadata.
  const gitDir = checked(
    command(['git', 'rev-parse', '--absolute-git-dir'], source),
    'Git directory',
  )
  const sha = checked(command(['git', 'rev-parse', 'HEAD'], source), 'checkout SHA')
  return { GIT_DIR: gitDir, GIT_WORK_TREE: checkout, GITHUB_SHA: sha }
}

function verifyCoveragePlan(git: CheckoutIdentity) {
  const output = join(root, 'coverage-plan-output')
  const run = planSteps.filter((step) => step.run)
  assert.deepEqual(
    run.map((step) => step.id ?? step.name),
    ['preflight', 'Check lock registry provenance', 'tooling', 'plan'],
  )
  for (const step of run) {
    assert.ok(step.run)
    const result = checked(
      command(['bash', '-e', '-o', 'pipefail', '-c', step.run], checkout, {
        ...git,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'go-silex/unkillable-kit',
        BASE_SHA: git.GITHUB_SHA,
        HEAD_SHA: git.GITHUB_SHA,
        KIT_MAIN_PUSH: 'false',
      }),
      `coverage plan: ${step.id ?? step.name}`,
    )
    if (step.id === 'preflight') assert.match(result, /check-zero-edit-zones: OK/)
    if (step.id === 'tooling') assert.equal(result, 'tooling lane: run')
  }
  const outputs = readFileSync(output, 'utf8')
  for (const pattern of [
    /^run=(?:true|false)$/m,
    /^groups=\[/m,
    /^parts=\[/m,
    /^tooling-shards=\[/m,
  ]) {
    assert.match(outputs, pattern)
  }
  console.log('Kit: coverage-plan shell steps passed without Node')
}

function verify(mode: 'Kit' | 'Product', git: CheckoutIdentity) {
  const runnerTemp = join(root, mode)
  // Exercise the shell with evaluated job outputs; ci-preflight.test.ts covers Actions expressions.
  const vars = {
    ...git,
    RUNNER_TEMP: runnerTemp,
    PRODUCERS_RESULT: 'success',
    COVERAGE_RESULT: 'success',
    PARTS_RESULT: 'success',
  }
  function plan<T>(recipe: string, flag: string): T {
    const args = ['bun', 'run', recipe, '--', flag]
    return JSON.parse(checked(command(args, checkout, vars), `${mode}: ${args.join(' ')}`)) as T
  }
  function step(name: string, extra: Record<string, string> = {}) {
    const script = steps.find((item) => item.name === name)?.run
    assert.ok(script, `missing run block: ${name}`)
    return command(
      ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script],
      checkout,
      { ...vars, ...extra },
    )
  }
  function receipt(path: string, group: string, lane: Plan, tasks: string[], extra = {}) {
    write(
      join(runnerTemp, path),
      JSON.stringify({
        version: 1,
        group,
        repository: env.GITHUB_REPOSITORY,
        checkoutSha: git.GITHUB_SHA,
        runId: env.GITHUB_RUN_ID,
        runAttempt: env.GITHUB_RUN_ATTEMPT,
        recipeHash: lane.recipeHash,
        runnerHash: lane.runnerHash,
        tasks,
        results: tasks.map((task) => ({ task, exitCode: 0 })),
        complete: true,
        ...extra,
      }),
    )
  }

  const full = plan<Plan>('validate:full', '--plan')
  const groups = plan<Group[]>('validate:full', '--coverage-plan')
  const parts = plan<Parts[]>('validate:full', '--coverage-parts-plan')
  assert.equal(
    groups.some(({ workspaces }) => workspaces.includes(productApp)),
    mode === 'Product',
  )
  receipt('root-receipts/root-core.json', 'core', full, full.core)
  const attempt = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`
  const coverageName = (shard: string) => `root-coverage-${shard.replace('/', '__')}.json`
  function coverage(id: string, shard: string, partition?: { count: number; blobs: string[] }) {
    receipt(
      `coverage-receipts/root-coverage-${attempt}-${id}/${coverageName(shard)}`,
      'coverage',
      full,
      full.coverage,
      { shard, ...(partition && { partition }) },
    )
  }
  for (const { id, workspaces } of groups) for (const shard of workspaces) coverage(id, shard)
  for (const { id, workspace, count } of parts) {
    coverage(`merge-${id}`, workspace, { count, blobs: Array<string>(count).fill('a'.repeat(64)) })
  }
  checked(step('Stage Coverage receipts'), `${mode}: Stage Coverage receipts`)

  const tooling = plan<Plan>('validate:tooling', '--plan')
  const shards = toolingShardTasks(tooling.tasks)
  for (const [offset, tasks] of shards.entries()) {
    const index = offset + 1
    receipt(
      `tooling-receipts/tooling-${attempt}-${index}/tooling-${index}.json`,
      'tooling',
      tooling,
      tasks,
      { index, count: shards.length },
    )
  }
  assert.match(
    checked(step('Join Tooling receipts'), `${mode}: Join Tooling receipts`),
    /tooling passed by current-run join/,
  )
  function joinRoot(selection: 'true' | 'false') {
    return step('Join Root receipts', { TOOLING_SELECTION: selection })
  }
  assert.match(
    checked(joinRoot('true'), `${mode}: selected Tooling`),
    /full Root passed by current-run join/,
  )
  rmSync(join(runnerTemp, 'tooling-receipts'), { recursive: true })
  assert.match(
    checked(joinRoot('false'), `${mode}: unselected Tooling`),
    /full Root passed by current-run join/,
  )
  if (mode === 'Product') {
    rmSync(join(runnerTemp, 'root-receipts', coverageName(productApp)))
    const missing = joinRoot('false')
    assert.notEqual(missing.status, 0, 'the Product coverage receipt must be required')
    assert.ok(
      missing.stderr.includes(
        `coverage receipts missing from the selected workspace bar: ${productApp}`,
      ),
      missing.stderr,
    )
  }
  console.log(`${mode}: no-Node CI join passed with Tooling selected and unselected`)
}

try {
  const git = fixture()
  verifyCoveragePlan(git)
  verify('Kit', git)
  write(
    join(checkout, productApp, 'package.json'),
    JSON.stringify({
      name: 'gate-product-api',
      private: true,
      scripts: { typecheck: 'false', 'test:coverage': 'false' },
    }),
  )
  write(join(checkout, 'config/product/coverage-order.txt'), `high ${productApp}\n`)
  verify('Product', git)
} finally {
  rmSync(root, { recursive: true, force: true })
}
