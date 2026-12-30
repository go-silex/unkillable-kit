import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { OMISSION_FILE, readKitRoster, ZONES_FILE } from './lib/kit-apps'
import { kitOnly, productManifest } from './lib/kit-only.ts'
import { copyLoader, fixtureZones } from './lib/omission-fixture'
import { outerProofShards, stageOuterProofReceipts } from './lib/outer-proof-receipts.ts'
import type { Step as WorkflowStep } from './lib/workflow-expressions'
import { productProbeBatches } from './root-gate-product-contract.ts'
import { productContractToolingTasks } from './root-gate-product-probes.ts'
import { toolingShardTasks } from './root-gate-tooling'

const source = resolve(import.meta.dirname, '../..')
const productApp = 'apps/gate-product-api'
const marker = 'config/product/inheritance.json'
type Step = Pick<WorkflowStep, 'id' | 'name' | 'run' | 'uses'>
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
  toolingScope?: string
  toolingTasks?: string[]
  toolingShards?: unknown[]
}
type Group = { id: string; workspaces: string[] }
type Parts = { id: string; workspace: string; count: number }
type CheckoutIdentity = { GIT_DIR: string; GIT_WORK_TREE: string; GITHUB_SHA: string }

// No install or producer execution: copy only the inputs to the join and synthesize its downloads.
const root = mkdtempSync(join(tmpdir(), 'ci-join-no-node-'))
const checkout = join(root, 'checkout')
const bin = join(root, 'bin')
const home = join(root, 'home')
const pushEvent = join(root, 'push-event.json')
const env = {
  PATH: bin,
  HOME: home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF: 'refs/heads/fixture',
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

function runStep(vars: Record<string, string>, name: string, extra: Record<string, string> = {}) {
  const script = steps.find((item) => item.name === name)?.run
  assert.ok(script, `missing run block: ${name}`)
  return command(
    ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script],
    checkout,
    { ...vars, ...extra },
  )
}

// The step env of a light Product push, where only the Core receipt exists.
function lightPush(runnerTemp: string) {
  return {
    GITHUB_REF: 'refs/heads/main',
    GITHUB_STEP_SUMMARY: join(runnerTemp, 'summary'),
    TREE_ROLE: 'product',
    TOOLING_RESULT: 'skipped',
    COVERAGE_RESULT: 'skipped',
    PARTS_RESULT: 'skipped',
    TOOLING_SELECTION: 'true',
  }
}

function fixture(): CheckoutIdentity {
  mkdirSync(bin)
  mkdirSync(home)
  symlinkSync(process.execPath, join(bin, 'bun'))
  for (const name of ['bash', 'cmp', 'dirname', 'git', 'ln', 'mkdir', 'mv', 'sh']) {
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
    'scripts/kit/ci-job-budget.ts',
    'scripts/kit/check-zero-edit-zones.ts',
    'scripts/kit/check-lock-provenance.ts',
    'scripts/kit/check-release-age-excludes.ts',
    'scripts/kit/inheritance-preflight.ts',
    'scripts/kit/lib/root-gate-receipt.ts',
    'scripts/kit/lib/workflow-log.ts',
    'scripts/kit/lib/physical-path.ts',
    'scripts/kit/lib/tooling-shards.ts',
    'scripts/kit/lib/outer-proof-receipts.ts',
    'scripts/kit/lib/product-dependabot.ts',
    'scripts/kit/select-outer-proof.ts',
    'scripts/kit/test-coverage.ts',
    ...new Bun.Glob('packages/*/package.json').scanSync({ cwd: source }),
    ...new Bun.Glob('scripts/kit/lock-provenance/*.ts').scanSync({ cwd: source }),
    ...[...new Bun.Glob('scripts/kit/root-gate*.ts').scanSync({ cwd: source })].filter(
      (path) => !path.endsWith('.test.ts'),
    ),
  ]) {
    const target = join(checkout, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, path), target)
  }
  const policy = kitOnly(readFileSync(join(source, ZONES_FILE), 'utf8'))
  assert.ok(policy, 'Kit zones must declare kit_only')
  for (const path of policy.files) {
    const target = join(checkout, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(source, path), target)
  }
  copyLoader(source, checkout)
  const head = checked(command(['git', 'rev-parse', 'HEAD'], source), 'checkout SHA')
  let lockBase = head
  // This fixture is a Kit tree. A Product clone's bun.lock also holds its own Apps and the sources,
  // registries and release-age excludes that only its Product files admit: take the lock of the
  // Kit commit the clone inherits, which matches the Kit inputs copied above.
  if (existsSync(join(source, marker))) {
    const { upstreamCommit } = JSON.parse(readFileSync(join(source, marker), 'utf8'))
    lockBase = String(upstreamCommit ?? '').trim()
    // Like the inheritance preflight, never fetch: a partial clone missing this blob fails here.
    // Git before 2.45 ignores GIT_NO_LAZY_FETCH; an empty protocol allowlist refuses any transport.
    const lock = command(['git', 'cat-file', 'blob', `${lockBase}:bun.lock`], source, {
      GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '',
    })
    checked(lock, `inherited Kit bun.lock at ${lockBase}; fetch that Kit commit with its blobs`)
    write(join(checkout, 'bun.lock'), lock.stdout)
  }
  // A push with an unchanged Kit lock tests the real preflight without a full registry audit.
  write(pushEvent, JSON.stringify({ before: lockBase }))
  for (const app of readKitRoster(checkout).apps) {
    write(
      join(checkout, 'apps', app, 'package.json'),
      JSON.stringify({ name: `@fixture/${app}`, scripts: { 'test:coverage': 'false' } }),
    )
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
  return { GIT_DIR: gitDir, GIT_WORK_TREE: checkout, GITHUB_SHA: head }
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
        GITHUB_EVENT_PATH: pushEvent,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'go-silex/unkillable-kit',
        BASE_SHA: git.GITHUB_SHA,
        HEAD_SHA: git.GITHUB_SHA,
        KIT_MAIN_PUSH: 'false',
        GITHUB_REF: 'refs/heads/main',
        TOOLING_SELECTION: 'true',
      }),
      `coverage plan: ${step.id ?? step.name}`,
    )
    if (step.id === 'preflight') assert.match(result, /check-zero-edit-zones: OK/)
    if (step.id === 'tooling') assert.equal(result, 'tooling lane: run')
  }
  const outputs = readFileSync(output, 'utf8')
  const vars = { ...git, GITHUB_REPOSITORY: 'go-silex/unkillable-kit', TREE_ROLE: 'kit' }
  const baseline = (recipe: string, flag: string) =>
    checked(command(['bun', 'run', recipe, '--', flag], checkout, vars), `Kit: ${flag}`)
  const tooling = JSON.parse(baseline('validate:tooling', '--plan')) as { toolingShards: unknown }
  assert.equal(
    outputs,
    [
      'run=true',
      `groups=${baseline('validate:full', '--coverage-plan')}`,
      `parts=${baseline('validate:full', '--coverage-parts-plan')}`,
      `tooling-shards=${JSON.stringify(tooling.toolingShards)}`,
      'outer-proof-role=kit',
      'outer-proof=true',
      `tooling-matrix=${JSON.stringify([
        ...(tooling.toolingShards as unknown[]),
        ...outerProofShards.map((proof) => ({
          id: `proof-${proof}`,
          proof,
        })),
      ])}`,
      '',
    ].join('\n'),
    'outer proof selection must not change the existing Kit producer plans',
  )
  console.log('Kit: coverage-plan shell steps passed without Node')
}

function receiptWriter(directory: string, vars: Record<string, string>) {
  return (path: string, group: string, lane: Plan, tasks: string[], extra = {}) => {
    write(
      join(directory, path),
      JSON.stringify({
        version: 1,
        group,
        repository: vars.GITHUB_REPOSITORY ?? env.GITHUB_REPOSITORY,
        checkoutSha: vars.GITHUB_SHA,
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
}

function verify(mode: 'Kit' | 'Product', git: CheckoutIdentity) {
  const runnerTemp = join(root, mode)
  // Exercise the shell with evaluated job outputs; ci-preflight.test.ts covers Actions expressions.
  const vars: Record<string, string> = {
    ...git,
    GITHUB_REPOSITORY: mode === 'Kit' ? 'go-silex/unkillable-kit' : env.GITHUB_REPOSITORY,
    RUNNER_TEMP: runnerTemp,
    PRODUCERS_RESULT: 'success',
    COVERAGE_RESULT: 'success',
    TREE_ROLE: mode.toLowerCase(),
    OUTER_PROOF_SELECTION: 'false',
  }
  function plan<T>(recipe: string, flag: string): T {
    const args = ['bun', 'run', recipe, '--', flag]
    return JSON.parse(checked(command(args, checkout, vars), `${mode}: ${args.join(' ')}`)) as T
  }
  const step = (name: string, extra?: Record<string, string>) => runStep(vars, name, extra)
  const receipt = receiptWriter(runnerTemp, vars)

  const full = plan<Plan>('validate:full', '--plan')
  const groups = plan<Group[]>('validate:full', '--coverage-plan')
  const parts = plan<Parts[]>('validate:full', '--coverage-parts-plan')
  const partsResult = { PARTS_RESULT: parts.length ? 'success' : 'skipped' }
  assert.equal(
    groups.some(({ workspaces }) => workspaces.includes(productApp)),
    mode === 'Product',
  )
  receipt('root-receipts/root-core.json', 'core', full, full.core)
  function verifyLightPush() {
    const light = lightPush(runnerTemp)
    const lightJoin = (extra: Record<string, string> = {}) =>
      step('Join Root receipts', { ...light, ...extra })
    for (const ref of ['refs/heads/main', 'refs/heads/staging']) {
      assert.match(checked(lightJoin({ GITHUB_REF: ref }), ref), /light Product push Core proof/)
    }
    for (const key of ['COVERAGE_RESULT', 'PARTS_RESULT', 'TOOLING_RESULT']) {
      for (const result of ['failure', 'cancelled', 'success']) {
        assert.notEqual(lightJoin({ [key]: result }).status, 0, `${key}: ${result}`)
      }
    }
    assert.notEqual(lightJoin({ PRODUCERS_RESULT: 'failure' }).status, 0)
    rmSync(join(runnerTemp, 'root-receipts/root-core.json'))
    assert.notEqual(lightJoin().status, 0, 'missing Core receipt')
    receipt('root-receipts/root-core.json', 'core', full, full.core, { runAttempt: '1' })
    assert.notEqual(lightJoin().status, 0, 'stale Core receipt')
    receipt('root-receipts/root-core.json', 'core', full, full.core)
  }
  if (mode === 'Product') verifyLightPush()
  const fullContexts =
    mode === 'Kit'
      ? ['main', 'staging'].map((branch) => ({
          GITHUB_EVENT_NAME: 'push',
          GITHUB_REF: `refs/heads/${branch}`,
          TREE_ROLE: 'kit',
        }))
      : [
          {
            GITHUB_EVENT_NAME: 'workflow_dispatch',
            GITHUB_REF: 'refs/heads/main',
            TREE_ROLE: 'product',
          },
        ]
  for (const context of fullContexts) {
    const result = step('Join Root receipts', {
      ...context,
      ...partsResult,
      TOOLING_SELECTION: 'true',
    })
    assert.notEqual(result.status, 0, `${mode} ${context.GITHUB_EVENT_NAME}: Core alone must fail`)
  }
  const attempt = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`
  const coverageName = (shard: string) => `root-coverage-${shard.replace('/', '__')}.json`
  function coverage(id: string, shard: string, partition?: { count: number; blobs: string[] }) {
    receipt(
      `shard-receipts/root-coverage-${attempt}-${id}/${coverageName(shard)}`,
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

  const { tooling, shards } = toolingEvidence()
  function toolingEvidence() {
    if (mode === 'Kit') {
      const tooling = plan<Plan>('validate:tooling', '--plan')
      assert.equal(tooling.toolingScope, 'full')
      assert.ok(tooling.toolingTasks && tooling.toolingShards)
      const shards = toolingShardTasks(
        tooling.toolingTasks,
        undefined,
        undefined,
        tooling.toolingShards.length,
      )
      return { tooling, shards }
    }
    // A light push has no Tooling producer. Dispatch uses the full Product contract.
    vars.GITHUB_EVENT_NAME = 'workflow_dispatch'
    vars.GITHUB_REF = 'refs/heads/main'
    const tooling = productContractPlan(vars)
    assert.notEqual(tooling.recipeHash, full.recipeHash)
    assert.ok(tooling.toolingTasks)
    assertProductRefusals(vars)
    assertProductWorkflow(git, tooling.toolingShards)
    return { tooling, shards: productProbeBatches(tooling.toolingTasks) }
  }
  for (const [offset, tasks] of shards.entries()) {
    const index = offset + 1
    receipt(
      `shard-receipts/tooling-${attempt}-${index}/tooling-${index}.json`,
      'tooling',
      tooling,
      tasks,
      { index, count: shards.length },
    )
  }
  receipt(`shard-receipts/root-core-${attempt}/root-core.json`, 'core', full, full.core)
  checked(
    step('Stage shard receipts', {
      SHARD_PATTERN: `@(root-core-${attempt}|@(root-coverage|tooling)-${attempt}-*)`,
    }),
    `${mode}: Stage shard receipts`,
  )
  for (const context of fullContexts) {
    const result = step('Join Root receipts', {
      ...context,
      ...partsResult,
      TOOLING_SELECTION: 'true',
    })
    assert.match(
      checked(result, `${mode} ${context.GITHUB_EVENT_NAME}: full receipts`),
      /full Root passed/,
    )
  }
  assert.match(
    checked(step('Join Tooling receipts'), `${mode}: Join Tooling receipts`),
    /tooling passed by current-run join/,
  )
  // go-silex/unkillable-kit#527: attempt 2 re-ran only failed jobs. The jobs that passed on
  // attempt 1 keep their success, but this attempt's downloads lack their receipts.
  function verifyPartialRerun() {
    const hint =
      /Attempt 2 accepts only its own evidence, never an earlier attempt's, so a rerun of only the failed jobs cannot pass: if it was one, use "Re-run all jobs" on the same SHA/
    function refused(
      result: SpawnSyncReturns<string>,
      refusal: RegExp,
      partial: boolean,
      label: string,
    ) {
      const context = `${mode}: ${label}\n${result.stdout}${result.stderr}`
      assert.equal(result.status, 1, context)
      assert.match(result.stderr, refusal, context)
      if (partial) assert.match(result.stderr, hint, context)
      else assert.doesNotMatch(result.stderr, /Re-run all jobs/, context)
    }
    const rootJoin = (extra: Record<string, string> = {}) =>
      step('Join Root receipts', { ...partsResult, TOOLING_SELECTION: 'true', ...extra })
    const toolingJoin = (extra: Record<string, string> = {}) => step('Join Tooling receipts', extra)
    // Moves a download out of this attempt's view and returns the restore.
    function aside(path: string) {
      const away = join(root, `aside-${mode}-${basename(path)}`)
      renameSync(path, away)
      return () => renameSync(away, path)
    }
    const receipts = join(runnerTemp, 'root-receipts')
    const noCore = /root-gate: expected Core plus one receipt per selected coverage workspace/
    const restoreCore = aside(join(receipts, 'root-core.json'))
    refused(rootJoin(), noCore, true, 'Core not re-run')
    refused(
      rootJoin({ GITHUB_RUN_ATTEMPT: '1' }),
      new RegExp(`${noCore.source}\\n`),
      false,
      'Core missing on a first attempt',
    )
    // A re-run producer that fails again keeps its own cause and adds the guidance.
    refused(
      rootJoin({ COVERAGE_RESULT: 'failure' }),
      /root-gate: coverage producer did not succeed: failure\. /,
      true,
      'Core not re-run, re-run coverage failed again',
    )
    refused(
      rootJoin({ PRODUCERS_RESULT: 'failure' }),
      /root-gate: producer matrix did not succeed\. /,
      true,
      'Core not re-run, re-run Tooling failed again',
    )
    restoreCore()
    // The Core download failed and no coverage receipt matched: no receipts directory.
    const restoreReceipts = aside(receipts)
    refused(rootJoin(), noCore, true, 'no receipt re-run')
    restoreReceipts()
    const workspace = groups[0].workspaces[0]
    const restoreCoverage = aside(join(receipts, coverageName(workspace)))
    refused(
      rootJoin(),
      new RegExp(
        `root-gate: coverage receipts missing from the selected workspace bar: ${workspace}\\. `,
      ),
      true,
      'coverage group not re-run',
    )
    restoreCoverage()
    receipt('root-receipts/root-core.json', 'core', full, full.core, { runAttempt: '1' })
    refused(rootJoin(), /receipt identity mismatch: runAttempt\n/, false, 'attempt 1 Core receipt')
    receipt('root-receipts/root-core.json', 'core', full, full.core)

    const tools = join(runnerTemp, 'tooling-receipts')
    const shard = (index: number) => join(tools, `tooling-${attempt}-${index}`)
    const inventory = /root-gate: tooling receipt inventory mismatch/
    refused(
      toolingJoin({ PRODUCERS_RESULT: 'failure' }),
      /root-gate: producer matrix did not succeed\. /,
      true,
      'Tooling shard re-run and failed again',
    )
    refused(
      toolingJoin({ PRODUCERS_RESULT: 'failure', GITHUB_RUN_ATTEMPT: '1' }),
      /root-gate: producer matrix did not succeed\n/,
      false,
      'Tooling shard failed on a first attempt',
    )
    const restoreShard = aside(shard(2))
    refused(toolingJoin(), inventory, true, 'Tooling shard not re-run')
    refused(
      toolingJoin({ GITHUB_RUN_ATTEMPT: '1' }),
      /root-gate: tooling receipt inventory mismatch\n/,
      false,
      'Tooling shard missing on a first attempt',
    )
    restoreShard()
    const one = readFileSync(join(shard(1), 'tooling-1.json'), 'utf8')
    const restoreTools = aside(tools)
    // A single re-run shard downloads flat.
    write(join(tools, 'tooling-1.json'), one)
    refused(toolingJoin(), inventory, true, 'one Tooling shard re-run')
    rmSync(tools, { recursive: true })
    refused(toolingJoin(), inventory, true, 'no Tooling shard re-run: no download directory')
    restoreTools()
    write(join(tools, `tooling-${env.GITHUB_RUN_ID}-1-1/tooling-1.json`), one)
    refused(
      toolingJoin(),
      /root-gate: tooling receipt inventory mismatch\n/,
      false,
      'attempt 1 shard beside a complete set',
    )
    rmSync(join(tools, `tooling-${env.GITHUB_RUN_ID}-1-1`), { recursive: true })
    const shardReceipt = (extra = {}) =>
      receipt(
        `tooling-receipts/tooling-${attempt}-1/tooling-1.json`,
        'tooling',
        tooling,
        shards[0],
        { index: 1, count: shards.length, ...extra },
      )
    shardReceipt({ checkoutSha: 'f'.repeat(40) })
    refused(toolingJoin(), /tooling receipt mismatch: checkoutSha\n/, false, 'foreign head')
    shardReceipt()
    assert.match(
      checked(rootJoin(), `${mode}: restored receipts`),
      /full Root passed by current-run join/,
    )
    assert.match(
      checked(toolingJoin(), `${mode}: restored Tooling receipts`),
      /tooling passed by current-run join/,
    )
  }
  verifyPartialRerun()
  const unselected = { ...partsResult, TOOLING_SELECTION: 'false' }
  rmSync(join(runnerTemp, 'tooling-receipts'), { recursive: true })
  assert.match(
    checked(step('Join Root receipts', unselected), `${mode}: unselected Tooling`),
    /full Root passed by current-run join/,
  )
  if (mode === 'Product') {
    rmSync(join(runnerTemp, 'root-receipts', coverageName(productApp)))
    const missing = step('Join Root receipts', unselected)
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

const omittable = readKitRoster(source).omittable
const omission = (apps: string[]) => JSON.stringify({ version: 1, apps })
const declaration = join(checkout, OMISSION_FILE)
const joinArgs = (receipts: string, coverage = 'success', parts = 'success') => [
  '--ci-join',
  receipts,
  '--producers-result',
  'success',
  '--coverage-result',
  coverage,
  '--parts-result',
  parts,
]
const runRoot = (vars: Record<string, string>, ...args: string[]) =>
  command(['bun', 'run', 'validate:full', '--', ...args], checkout, vars)

function assertOmissionRefused(vars: Record<string, string>, rule: RegExp) {
  const result = runRoot(vars, ...joinArgs(join(root, 'absent-receipts')))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  const refusal = result.stderr.split('\n').find((line) => line.startsWith('root-gate: '))
  assert.ok(refusal, result.stderr)
  assert.match(refusal, rule)
  assert.doesNotMatch(result.stdout, /root-gate: running |full Root passed/)
}

function declareProductApp(tier: 'high' | 'lower') {
  write(
    join(checkout, productApp, 'package.json'),
    JSON.stringify({
      name: 'gate-product-api',
      private: true,
      scripts: { typecheck: 'false', 'test:coverage': 'false' },
    }),
  )
  write(join(checkout, 'config/product/coverage-order.txt'), `${tier} ${productApp}\n`)
}

function malformedDeclarations(vars: Record<string, string>) {
  for (const [invalid, rule] of [
    ['{', /omitted-kit-apps\.json: invalid JSON/],
    [
      '{"version":1,"version":1,"apps":["starter-web"]}',
      /omitted-kit-apps\.json: invalid JSON: .*duplicate decoded keys: "version"/,
    ],
    ['{"version":2,"apps":["starter-web"]}', /omitted-kit-apps\.json: version must be 1/],
    [
      '{"version":1,"apps":["starter-web"],"extra":true}',
      /omitted-kit-apps\.json: unknown key "extra"/,
    ],
    [omission([]), /omitted-kit-apps\.json: apps must be a non-empty array/],
    ['{"version":1,"apps":[42]}', /omitted-kit-apps\.json: apps\[0\] must be a string/],
    [omission(['starter-web', 'starter-web']), /starter-web: listed twice/],
    [omission(['starer-web']), /"starer-web": unknown Kit App/],
    [omission(['gate-product-api']), /"gate-product-api": unknown Kit App/],
    [
      '{"version":1,"\\u0061pps":["starter-web"],"apps":["starter-web"]}',
      /omitted-kit-apps\.json: invalid JSON: .*duplicate decoded keys: "apps"/,
    ],
    ['{"version":1,"apps":["starter-web"],}', /omitted-kit-apps\.json: invalid JSON/],
  ] as const) {
    write(declaration, invalid)
    assertOmissionRefused(vars, rule)
  }
  rmSync(declaration)
  symlinkSync('inheritance.json', declaration)
  assertOmissionRefused(vars, /omitted-kit-apps\.json: must be a regular file, not a symbolic link/)
  rmSync(declaration)
  mkdirSync(declaration)
  assertOmissionRefused(vars, /omitted-kit-apps\.json: must be a regular file/)
  rmSync(declaration, { recursive: true })
  write(declaration, omission(['starter-web']))
  const product = join(checkout, 'config/product')
  renameSync(product, `${product}-linked`)
  symlinkSync('product-linked', product)
  assertOmissionRefused(vars, /config\/product must be a directory, not a symbolic link/)
  rmSync(product)
  renameSync(`${product}-linked`, product)
}

const dependent = (dependencies: Record<string, string>, section = 'dependencies') =>
  JSON.stringify({ name: 'gate-product-api', [section]: dependencies })
const dependsOnStarter = (section: string, dep: string) =>
  new RegExp(
    `starter-web: omitted, but apps/gate-product-api/package\\.json ${section} ${dep} depends on its package @fixture/starter-web`,
  )

function omissionConflicts(vars: Record<string, string>) {
  for (const [file, value, rule] of [
    [
      `${productApp}/package.json`,
      dependent({ '@fixture/starter-web': '*' }, 'devDependencies'),
      dependsOnStarter('devDependencies', '@fixture/starter-web'),
    ],
    [
      `${productApp}/package.json`,
      dependent({ 'starter-alias': 'workspace:../starter-web' }),
      dependsOnStarter('dependencies', 'starter-alias'),
    ],
    [
      `${productApp}/package.json`,
      dependent({ 'starter-alias': 'workspace:@fixture/starter-web@*' }),
      dependsOnStarter('dependencies', 'starter-alias'),
    ],
    [
      `${productApp}/package.json`,
      dependent({ 'starter-alias': '../starter-web' }, 'devDependencies'),
      dependsOnStarter('devDependencies', 'starter-alias'),
    ],
    [
      `${productApp}/package.json`,
      '{"name":"gate-product-api","dependencies":{"@fixture/starter-web":"*"},"dependencies":{}}',
      /apps\/gate-product-api\/package\.json: invalid manifest/,
    ],
    [
      'config/product/coverage-order.txt',
      'lower apps/starter-web\n',
      /starter-web: omitted, but config\/product\/coverage-order\.txt:1 declares apps\/starter-web/,
    ],
    [
      'config/product/coverage-partitions.txt',
      'apps/starter-web 2\n',
      /starter-web: omitted, but config\/product\/coverage-partitions\.txt:1 declares apps\/starter-web/,
    ],
    [
      'config/product/zero-edit-exceptions.json',
      '{"version":1,"exceptions":[{"path":"apps/starter-web/package.json"}]}',
      /starter-web: omitted, but config\/product\/zero-edit-exceptions\.json holds an exception for apps\/starter-web\/package\.json/,
    ],
    [
      'apps/starter-web/src/value.ts',
      'export const value = true\n',
      /starter-web: declared omitted but present: apps\/starter-web\/src\/value\.ts/,
    ],
    [
      'apps/starter-web/.dev.vars',
      'EXAMPLE=fixture\n',
      /starter-web: declared omitted but present: apps\/starter-web\/\.dev\.vars/,
    ],
  ] as const) {
    const path = join(checkout, file)
    const before = existsSync(path) ? readFileSync(path, 'utf8') : undefined
    write(path, value)
    assertOmissionRefused(vars, rule)
    if (before === undefined) rmSync(path)
    else write(path, before)
  }
  const modules = join(checkout, 'apps/starter-web/node_modules')
  symlinkSync('../example-api', modules)
  assertOmissionRefused(
    vars,
    /starter-web: declared omitted but present: apps\/starter-web\/node_modules/,
  )
  rmSync(modules)
  // Bun reads a linked workspace manifest, and so does the dependents check.
  const shared = join(checkout, 'config/product/shared-manifest.json')
  write(shared, dependent({ '@fixture/starter-web': '*' }))
  mkdirSync(join(checkout, productApp), { recursive: true })
  symlinkSync(
    '../../config/product/shared-manifest.json',
    join(checkout, productApp, 'package.json'),
  )
  assertOmissionRefused(vars, dependsOnStarter('dependencies', '@fixture/starter-web'))
  rmSync(join(checkout, productApp, 'package.json'))
  rmSync(shared)
  const carried = join(checkout, 'apps/starter-api/package.json')
  const before = readFileSync(carried, 'utf8')
  rmSync(carried)
  assertOmissionRefused(
    vars,
    /starter-api: undeclared omission: apps\/starter-api\/package\.json is missing/,
  )
  write(carried, before)
}

function verifyOmissionBar(
  omitted: string[],
  vars: Record<string, string>,
  expected: string[],
  partitioned?: string,
) {
  const runnerTemp = join(root, `omit-${omitted.join('-')}`)
  const receipts = join(runnerTemp, 'root-receipts')
  const inventory = checked(
    command(['bun', 'run', 'scripts/kit/test-coverage.ts'], checkout, {
      ...vars,
      COVERAGE_LIST_ONLY: '1',
    }),
    'standalone omitted App inventory',
  )
  assert.deepEqual(inventory.split('\n'), expected)
  const plan = <T>(flag: string): T => {
    const result = runRoot(vars, flag)
    const stdout = checked(result, `${flag}: ${omitted.join(', ')}`)
    const note = result.stderr.split('\n').filter((line) => line.startsWith('root-gate: omitted'))
    assert.equal(note.length, 1, result.stderr)
    for (const app of omitted) assert.ok(note[0].includes(app), note[0])
    return JSON.parse(stdout) as T
  }
  const full = plan<Plan>('--plan')
  const groups = plan<Group[]>('--coverage-plan')
  const parts = plan<Parts[]>('--coverage-parts-plan')
  assert.deepEqual(
    parts,
    partitioned
      ? [{ id: partitioned.replace('/', '__'), workspace: partitioned, count: 2, indices: [1, 2] }]
      : [],
  )
  assert.deepEqual(
    groups.flatMap(({ workspaces }) => workspaces).sort(),
    expected.filter((workspace) => workspace !== partitioned).sort(),
  )
  const receipt = receiptWriter(receipts, vars)
  function coverage(shard: string) {
    receipt(`root-coverage-${shard.replace('/', '__')}.json`, 'coverage', full, full.coverage, {
      shard,
      ...(shard === partitioned && {
        partition: { count: 2, blobs: ['a'.repeat(64), 'b'.repeat(64)] },
      }),
    })
  }
  receipt('root-core.json', 'core', full, full.core)
  // The join needs every roster; producer statuses need only the all-omitted push and PR.
  const allOmitted = omitted.length === omittable.length
  if (allOmitted && vars.GITHUB_EVENT_NAME !== 'pull_request') {
    const result = runStep(vars, 'Join Root receipts', {
      ...lightPush(runnerTemp),
      RUNNER_TEMP: runnerTemp,
      OUTER_PROOF_SELECTION: 'false',
      PRODUCERS_RESULT: 'success',
    })
    assert.match(
      checked(result, 'light Product push with Core alone'),
      /light Product push Core proof/,
    )
  }
  for (const workspace of expected) coverage(workspace)
  const args = joinArgs(receipts, 'success', partitioned ? 'success' : 'skipped')
  assert.match(
    checked(runRoot(vars, ...args), 'carried receipts only'),
    /full Root passed by current-run join/,
  )
  if (partitioned && omitted.length === 1) {
    // go-silex/unkillable-kit#527, the reported rerun: attempt 2 re-ran the failed part and the
    // merge, which lacked the other parts and failed; Core passed on attempt 1 and was not re-run.
    const merged = join(receipts, `root-coverage-${partitioned.replace('/', '__')}.json`)
    const core = join(receipts, 'root-core.json')
    const kept = [readFileSync(merged, 'utf8'), readFileSync(core, 'utf8')]
    rmSync(merged)
    rmSync(core)
    const failed = runRoot(vars, ...joinArgs(receipts, 'success', 'failure'))
    assert.equal(failed.status, 1, failed.stdout + failed.stderr)
    assert.match(
      failed.stderr,
      /coverage partitions producer did not succeed: failure\. Attempt 2 .*"Re-run all jobs" on the same SHA/,
    )
    write(merged, kept[0])
    write(core, kept[1])
  }
  if (allOmitted) {
    assertRefused(
      vars,
      joinArgs(receipts, 'skipped', 'skipped'),
      /coverage producer did not succeed: skipped/,
      'Packages still need coverage',
    )
    for (const status of ['failure', 'cancelled'])
      assertRefused(
        vars,
        joinArgs(receipts, 'success', status),
        new RegExp(`coverage partitions producer did not succeed: ${status}`),
        'an empty partition plan does not excuse a failed producer',
      )
  }
  if (omitted.length !== 1 || omitted[0] !== 'starter-web') return

  coverage('apps/starter-web')
  const extra = runRoot(vars, ...args)
  assert.equal(extra.status, 1, extra.stdout + extra.stderr)
  assert.match(
    extra.stderr,
    /coverage receipt does not match the selected workspace bar: apps\/starter-web/,
  )
  rmSync(join(receipts, 'root-coverage-apps__starter-web.json'))
  rmSync(join(receipts, 'root-coverage-apps__starter-api.json'))
  const missing = runRoot(vars, ...args)
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(
    missing.stderr,
    /coverage receipts missing from the selected workspace bar: apps\/starter-api/,
  )
}

function declareReplacementPartition(singleton: boolean, commit: (name: string) => string) {
  declareProductApp('lower')
  const partitions = join(checkout, 'config/product/coverage-partitions.txt')
  if (singleton) {
    // A carried Kit App, a malformed count, or a stray field is not a valid declaration.
    for (const lines of [
      ['apps/example-web 2'],
      [`${productApp} 1`],
      [`${productApp} 9`],
      [`${productApp} 2 extra`],
      [`${productApp} 2`, 'apps/example-web 2'],
    ]) {
      write(partitions, `${lines.join('\n')}\n`)
      assertOmissionRefused(
        { GITHUB_SHA: commit(`Product partitions ${lines.join(', ')}`) },
        new RegExp(
          `example-api: omitted, but config/product/coverage-partitions\\.txt:${lines.length} is not a partition of a Product App.*\\(ADR-0027 D5\\)`,
        ),
      )
    }
    for (const count of [2, 4, 5, 6, 8]) {
      write(partitions, `${productApp} ${count}\n`)
      const vars = { GITHUB_SHA: commit(`Product partitions into ${count}`) }
      const result = runRoot(vars, '--coverage-parts-plan')
      assert.deepEqual(JSON.parse(checked(result, `omission partition count ${count}`)), [
        {
          id: productApp.replace('/', '__'),
          workspace: productApp,
          count,
          indices: Array.from({ length: count }, (_, index) => index + 1),
        },
      ])
      assert.match(result.stderr, /root-gate: omitted/)
    }
    write(partitions, 'apps/nonexistent 2\n')
    assertOmissionRefused(
      { GITHUB_SHA: commit('Product declares a partition for a nonexistent workspace') },
      /example-api: omitted, but config\/product\/coverage-partitions\.txt:1 does not name a discovered Product App workspace: apps\/nonexistent/,
    )
  }
  write(partitions, `${productApp} 2\n`)
}

function verifyOmissions() {
  const identity = {
    GIT_AUTHOR_NAME: 'Omission fixture',
    GIT_AUTHOR_EMAIL: 'omission@example.invalid',
    GIT_COMMITTER_NAME: 'Omission fixture',
    GIT_COMMITTER_EMAIL: 'omission@example.invalid',
  }
  const git = (...args: string[]) =>
    checked(
      command(
        ['git', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args],
        checkout,
        identity,
      ),
      'omission fixture Git',
    )
  const commit = (name: string) => {
    git('add', '--all')
    git('commit', '-qm', name)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  const zones = join(checkout, ZONES_FILE)
  // Reduced parents have no runner and no kit_only files. Do not publish the real policy there.
  const kitZones = JSON.parse(fixtureZones(source))
  const setAllowlist = (apps: string[]) =>
    write(zones, JSON.stringify({ ...kitZones, omittable_apps: apps }))
  setAllowlist(omittable.filter((app) => app !== 'example-api'))
  write(join(checkout, '.gitignore'), 'node_modules\ndist/\n.dev.vars\n')
  rmSync(join(checkout, productApp), { recursive: true })
  rmSync(join(checkout, 'config/product/coverage-order.txt'))
  const legacy = commit('Kit before example-api became omittable')
  setAllowlist(omittable)
  const inherited = commit('Kit with all fixture Apps omittable')
  const kitVars = { GITHUB_REPOSITORY: 'go-silex/unkillable-kit', GITHUB_SHA: inherited }
  const kitOrder = checked(
    command(['bun', 'run', 'scripts/kit/test-coverage.ts'], checkout, { COVERAGE_LIST_KIT: '1' }),
    'full Kit inventory',
  ).split('\n')
  write(declaration, omission(['starter-web']))
  assertOmissionRefused(
    kitVars,
    /omitted-kit-apps\.json: a Kit tree cannot declare omitted Kit Apps/,
  )
  write(join(checkout, marker), JSON.stringify({ upstreamCommit: inherited }))
  assertOmissionRefused(
    {},
    /starter-web: declared omitted but present: apps\/starter-web\/package\.json/,
  )
  rmSync(declaration)
  rmSync(join(checkout, marker))
  // An origin carrying credentials yields its repository, never the credentials.
  const origin = 'github.com/go-silex/unkillable-kit.git'
  // A raw `@` in the password must not leave part of it behind; built so no scanner sees a URL.
  const userinfo = ['fixture-user', 'secret@placeholder'].join(':')
  git('remote', 'set-url', 'origin', `https://${userinfo}@${origin}`)
  const resolved = command(['bun', 'run', 'scripts/kit/resolve-tree-identity.ts'], checkout, {
    GITHUB_REPOSITORY: '',
  })
  const said = `${resolved.stdout}${resolved.stderr}`
  assert.match(said, /go-silex\/unkillable-kit/)
  assert.doesNotMatch(said, /secret|placeholder|fixture-user/)
  git('remote', 'set-url', 'origin', `https://${origin}`)

  // ADR-0027 D2: eligibility comes from the inherited commit, even if the checkout grants it.
  git('switch', '-q', '--detach', legacy)
  write(join(checkout, marker), JSON.stringify({ upstreamCommit: legacy }))
  write(declaration, omission(['example-api']))
  const legacyVars = { GITHUB_SHA: commit('Product requests an ineligible omission') }
  assertOmissionRefused(legacyVars, /example-api: not omittable/)
  setAllowlist(omittable)
  const grantedVars = { GITHUB_SHA: commit('Product grants itself omission eligibility') }
  assertOmissionRefused(grantedVars, /example-api: not omittable/)

  function omitFromInherited(omitted: string[]) {
    git('switch', '-q', '--detach', inherited)
    write(join(checkout, marker), JSON.stringify({ upstreamCommit: inherited }))
    write(declaration, omission(omitted))
    for (const app of omitted) rmSync(join(checkout, 'apps', app), { recursive: true })
    // A regular file beside the Apps is no workspace: it never breaks a valid omission.
    write(join(checkout, 'apps/README.md'), 'Product Apps\n')
  }
  function verifyAllOmitted() {
    omitFromInherited(omittable)
    const head = commit('Product omits every omittable Kit App')
    const absent = new Set(omittable.map((name) => `apps/${name}`))
    const expected = kitOrder.filter((path) => !absent.has(path))
    verifyOmissionBar(omittable, { GITHUB_SHA: head }, expected)

    git('switch', '-q', '--detach', inherited)
    git('merge', '-q', '--no-ff', '-m', 'Merge all-omitted Product PR', head)
    const event = join(root, 'all-omitted-event.json')
    write(
      event,
      JSON.stringify({ pull_request: { base: { sha: inherited }, head: { sha: head } } }),
    )
    verifyOmissionBar(
      omittable,
      {
        GITHUB_SHA: git('rev-parse', 'HEAD'),
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_EVENT_PATH: event,
      },
      expected,
    )
  }

  const mixed = ['example-api', 'starter-api', 'mcp-example']
  for (const omitted of [...omittable.map((app) => [app]), mixed]) {
    omitFromInherited(omitted)
    const replacesExample = omitted.includes('example-api')
    if (replacesExample) declareReplacementPartition(omitted.length === 1, commit)
    const vars = { GITHUB_SHA: commit(`Product omits ${omitted.join(', ')}`) }
    if (omitted.length === 1 && omitted[0] === 'starter-web') {
      malformedDeclarations(vars)
      omissionConflicts(vars)
      // These ignored, ordinary build directories do not make a deleted App present.
      write(join(checkout, 'apps/starter-web/node_modules/dep/index.js'), 'export {}\n')
      write(join(checkout, 'apps/starter-web/dist/bundle.js'), 'export {}\n')
    }
    const absent = new Set(omitted.map((name) => `apps/${name}`))
    const expected = kitOrder.filter((path) => !absent.has(path))
    if (replacesExample) expected.push(productApp)
    verifyOmissionBar(omitted, vars, expected, replacesExample ? productApp : undefined)
    if (omitted.length === 1 && omitted[0] === 'starter-web')
      rmSync(join(checkout, 'apps/starter-web'), { recursive: true })
  }
  verifyAllOmitted()
  assert.equal(existsSync(join(checkout, 'node_modules')), false)
  console.log(
    'Product: singleton and all omissions pass no-install planning and join; invalid omissions are refused',
  )
}

const productShardCount = 2

function stripProductAxis() {
  const policy = kitOnly(readFileSync(join(source, ZONES_FILE), 'utf8'))
  assert.ok(policy, 'Kit zones must declare kit_only')
  for (const path of policy.files) rmSync(join(checkout, path), { force: true })
  writeFileSync(
    join(checkout, 'package.json'),
    productManifest(readFileSync(join(source, 'package.json'), 'utf8'), policy),
  )
}

function productContractPlan(vars: Record<string, string>): Plan {
  const result = command(
    ['bun', 'run', 'validate:full', '--', '--product-contract', '--plan'],
    checkout,
    vars,
  )
  const text = `${result.stdout}${result.stderr}`
  assert.equal(result.status, 0, text)
  assert.doesNotMatch(text, /tooling-shards|select-tooling|select-outer-proof|root-gate-tooling/)
  const plan = JSON.parse(result.stdout) as Plan
  assert.equal(plan.toolingScope, 'product-contract')
  assert.deepEqual(plan.toolingTasks, [...productContractToolingTasks])
  assert.deepEqual(
    plan.toolingShards,
    Array.from({ length: productShardCount }, (_, offset) => ({
      index: offset + 1,
      count: productShardCount,
      id: `tooling-${offset + 1}`,
    })),
  )
  return plan
}

function assertRefused(vars: Record<string, string>, args: string[], rule: RegExp, label: string) {
  const result = runRoot(vars, ...args)
  const text = `${result.stdout}${result.stderr}`
  assert.equal(result.status, 1, `${label}\n${text}`)
  assert.match(result.stderr, rule, label)
  assert.doesNotMatch(text, /root-gate: running |tooling passed|full Root passed|toolingShards/)
}

function assertProductRefusals(vars: Record<string, string>) {
  assertRefused(vars, ['--product-contract'], /invalid or ambiguous options/, 'naked option')
  assertRefused(
    {
      ...vars,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF: 'refs/heads/fixture',
      TREE_ROLE: 'product',
    },
    ['--product-contract', '--plan'],
    /event push|Product CI checkout/,
    'TREE_ROLE is not an identity',
  )
  assertRefused(
    { ...vars, GITHUB_REPOSITORY: 'go-silex/unkillable-kit' },
    ['--product-contract', '--plan'],
    /allowlist|Product CI checkout/,
    'allowlisted origin',
  )
  const outside = command(
    ['bun', 'run', 'validate:full', '--', '--product-contract', '--plan'],
    checkout,
    { ...vars, GITHUB_ACTIONS: '' },
  )
  assert.notEqual(outside.status, 0, outside.stdout)
  assert.doesNotMatch(outside.stdout, /toolingShards/)
  const gone = command(['bun', 'run', 'validate:tooling', '--', '--plan'], checkout, vars)
  assert.notEqual(gone.status, 0, gone.stdout)
  assert.doesNotMatch(`${gone.stdout}${gone.stderr}`, /tooling passed/)
  const contract = join(checkout, 'scripts/kit/root-gate-product-contract.ts')
  const held = `${contract}.held`
  renameSync(contract, held)
  try {
    const missing = command(
      ['bun', 'run', 'validate:full', '--', '--product-contract', '--plan'],
      checkout,
      vars,
    )
    const text = `${missing.stdout}${missing.stderr}`
    assert.notEqual(missing.status, 0, text)
    assert.match(text, /root-gate-product-contract/)
    assert.doesNotMatch(text, /tooling-shards/)
  } finally {
    renameSync(held, contract)
  }
}

function assertProductWorkflow(git: CheckoutIdentity, shards: unknown) {
  const selection = planSteps.find((step) => step.id === 'tooling')
  const plan = planSteps.find((step) => step.id === 'plan')
  assert.ok(selection?.run && plan?.run)
  const output = join(root, 'product-plan-output')
  const vars = {
    ...git,
    GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY: env.GITHUB_REPOSITORY,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/main',
    BASE_SHA: git.GITHUB_SHA,
    HEAD_SHA: git.GITHUB_SHA,
    KIT_MAIN_PUSH: 'false',
  }
  const selected = command(['bash', '-e', '-o', 'pipefail', '-c', selection.run], checkout, vars)
  const selectedText = `${selected.stdout}${selected.stderr}`
  assert.equal(selected.status, 0, selectedText)
  assert.match(selected.stdout, /tooling lane: (run|skip)/)
  assert.doesNotMatch(selectedText, /Tooling selector::exit|select-tooling/)
  const planned = command(['bash', '-e', '-o', 'pipefail', '-c', plan.run], checkout, {
    ...vars,
    TOOLING_SELECTION: 'true',
  })
  const plannedText = `${planned.stdout}${planned.stderr}`
  assert.equal(planned.status, 0, plannedText)
  assert.doesNotMatch(
    plannedText,
    /tooling-shards|select-outer-proof|select-tooling|validate:tooling/,
  )
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8')
      .trimEnd()
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => {
        const index = line.indexOf('=')
        return [line.slice(0, index), line.slice(index + 1)]
      }),
  )
  assert.equal(outputs['outer-proof-role'], 'product')
  assert.equal(outputs['outer-proof'], 'false')
  assert.deepEqual(JSON.parse(outputs['tooling-shards']), shards)
  assert.deepEqual(JSON.parse(outputs['tooling-matrix']), shards)
}

function verifyOuterProofInventory() {
  const downloads = mkdtempSync(join(root, 'ci-proof-receipts-'))
  for (const shard of outerProofShards.slice(1))
    mkdirSync(join(downloads, `outer-proof-1-2-${shard}`))
  assert.throws(() => stageOuterProofReceipts(downloads, downloads, '1-2'), /missing .*core/)
  mkdirSync(join(downloads, 'outer-proof-1-2-core'))
  for (const shard of ['coverage', 'extra']) {
    const path = join(downloads, `outer-proof-1-2-${shard}`)
    mkdirSync(path)
    assert.throws(() => stageOuterProofReceipts(downloads, downloads, '1-2'), /unexpected outer/)
    rmSync(path, { recursive: true })
  }
}

try {
  verifyOuterProofInventory()
  const git = fixture()
  verifyCoveragePlan(git)
  verify('Kit', git)
  stripProductAxis()
  declareProductApp('high')
  write(join(checkout, marker), JSON.stringify({ upstreamCommit: git.GITHUB_SHA }))
  verify('Product', git)
  rmSync(join(checkout, marker))
  verifyOmissions()
} finally {
  rmSync(root, { recursive: true, force: true })
}
