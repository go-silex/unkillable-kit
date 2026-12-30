import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { countCiJobs } from './ci-job-budget.ts'
import { gateFlags } from './lib/hook-runtime.ts'
import { readKitRoster } from './lib/kit-apps'
import { copyLoader, fixtureZones } from './lib/omission-fixture'
import {
  context,
  coverageReceiptName,
  dependencies,
  enabled,
  evaluate,
  type Job,
  type Plan,
  type Result,
  type Value,
  type WorkflowEvent,
} from './lib/workflow-expressions.ts'
import { hasProductMarker } from './resolve-tree-identity'
import { productContractToolingTasks, productPushToolingTasks } from './root-gate-product-probes'

const root = resolve(import.meta.dirname, '../..')
const kit = !hasProductMarker(root)
const outerProofShards: readonly string[] | undefined = kit
  ? (await import(join(import.meta.dirname, 'lib/outer-proof-receipts.ts'))).outerProofShards
  : undefined
const workflow = Bun.YAML.parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, Job>
}
const jobs = workflow.jobs
const appWorkflow = Bun.YAML.parse(
  readFileSync(join(root, '.github/workflows/coverage-app.yml'), 'utf8'),
) as {
  on: { workflow_call: { inputs: { proof: { default: boolean } } } }
  jobs: Record<string, Job>
}

// A local hook can launch these fixtures with Git aimed at the hook's repository.
function invocationEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
}

function fixtureEnv(fixture: string) {
  return {
    ...invocationEnv(),
    HOME: fixture,
    XDG_CONFIG_HOME: join(fixture, 'xdg'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com',
  }
}

function fixtureGit(cwd: string, env: NodeJS.ProcessEnv) {
  return (...args: string[]) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
    if (result.error) throw result.error
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
}

function portedLauncherInventory() {
  const launchers = [
    [
      'ci.yml',
      workflow,
      [
        'check-zero-edit-zones',
        'ci-install',
        'ci-install',
        'inheritance-preflight',
        'inheritance-preflight',
        'inheritance-preflight',
      ],
    ],
    ['secret-scan.yml', null, ['trufflehog-check', 'trufflehog-check']],
    ['staging-pin.yml', null, ['pin-staging', 'push-staging']],
  ] as const
  for (const [file, parsed, expected] of launchers) {
    const { jobs: workflowJobs } =
      parsed ??
      (Bun.YAML.parse(
        readFileSync(join(root, '.github/workflows', file), 'utf8'),
      ) as typeof workflow)
    const found: string[] = []
    for (const [id, job] of Object.entries(workflowJobs)) {
      for (const step of job.steps ?? []) {
        const run = step.run?.replace(/\\\n/g, ' ') ?? ''
        for (const [, flags, script] of run.matchAll(
          /(?:^|[\s(])bun[ \t]+([^;\n]*?)scripts\/kit\/(check-zero-edit-zones|ci-install|inheritance-preflight|trufflehog-check|pin-staging|push-staging)\.ts\b/g,
        )) {
          found.push(script)
          assert.ok(
            flags.split(/\s+/).includes('--no-install'),
            `${file}:${id}:${step.name ?? step.id ?? 'run'}: ${script} needs --no-install`,
          )
        }
      }
    }
    assert.deepEqual(found.sort(), expected, `${file} ported launcher inventory`)
  }
}

function hookLauncherInventory(): void {
  const recipe = 'bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/'
  const hook = readFileSync(join(root, '.lefthook/pre-push/trufflehog.sh'), 'utf8').trimEnd()
  // V16 reads the first word after `exec` on its own line, not later operands.
  assert.deepEqual(hook.split('\n'), [
    '#!/usr/bin/env bash',
    `unset BUN_OPTIONS "\${!BUN_CONFIG_@}"`,
    `exec ${recipe}trufflehog-check.ts`,
  ])
  assert.deepEqual(gateFlags(root), [
    '--no-env-file',
    `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
    '--no-install',
  ])
  const lefthook = readFileSync(join(root, 'lefthook.yml'), 'utf8')
  const hookRecipe = `bash -c 'unset BUN_OPTIONS "\${!BUN_CONFIG_@}"; exec bun "$@"' -- ${recipe.slice(4)}`
  assert.ok(lefthook.includes(`run: ${hookRecipe}lefthook-pre-commit.ts\n`))
  assert.ok(lefthook.includes(`run: ${hookRecipe}lefthook-commit-msg.ts "{1}"\n`))
  // select-tooling.test.ts runs the lane script; Lefthook must still start it with its inputs.
  type PrePush = { 'pre-push'?: { scripts?: Record<string, Record<string, unknown>> } }
  const lanes = (Bun.YAML.parse(lefthook) as PrePush)['pre-push']?.scripts?.['validate.sh']
  assert.deepEqual(
    lanes && {
      runner: lanes.runner,
      args: lanes.args,
      skip: lanes.skip,
      use_stdin: lanes.use_stdin,
    },
    { runner: 'bash', args: '"{1}"', skip: false, use_stdin: true },
    'lefthook.yml pre-push must pass the remote name and updates to validate.sh',
  )
  const stack = readFileSync(join(root, '.dev/stack.yml'), 'utf8')
  assert.ok(stack.includes(`worktree_teardown: ${recipe}worktree-teardown.ts\n`))
  for (const script of ['ci-install', 'worktree-setup', 'worktree-teardown']) {
    const shim = readFileSync(join(root, `scripts/kit/${script}.sh`), 'utf8')
      .trimEnd()
      .split('\n')
    assert.equal(shim.length, 3, script)
    assert.ok(
      shim[2]?.includes(`--no-install "$root/scripts/kit/${script}.ts" "$@"`),
      `${script} shim needs --no-install`,
    )
  }
}

function rootJoin(
  event: 'push' | 'pull_request',
  results: Record<string, Result>,
  tooling = '',
  plan: Plan = {},
): string[] {
  const job = jobs.ci
  assert.ok(enabled(job, event, results), 'final ci must run after failure or skip')
  const joinStep = job.steps?.find((step) => step.name === 'Join Root receipts')
  assert.ok(joinStep?.run && joinStep.env, 'missing receipt join step')
  assert.ok(
    joinStep.if && /\b(always|failure|cancelled)\s*\(/.test(joinStep.if),
    'receipt join must run after earlier step failure',
  )
  assert.equal(evaluate(joinStep.if, context(event, results, tooling, plan), false), 'true')
  const direct = Object.fromEntries(dependencies(job).map((id) => [id, results[id]]))
  const evaluationContext = context(event, direct, tooling, plan)
  const env = Object.fromEntries(
    Object.entries(joinStep.env).map(([key, expression]) => [
      key,
      evaluate(expression, evaluationContext, false),
    ]),
  )
  return replayRun(joinStep.run, evaluationContext, '/fixture with spaces', env)
}
function joinVerdict(
  event: 'push' | 'pull_request',
  results: Record<string, Result>,
  tooling = '',
  plan: Plan = {},
): string {
  const args = rootJoin(event, results, tooling, plan)
  return args[args.indexOf('--producers-result') + 1] ?? ''
}

function preflight(cwd: string, env = invocationEnv(), output: string[] = []): boolean {
  const steps = jobs['coverage-plan'].steps
  assert.ok(steps)
  const step = steps.find((candidate) => candidate.id === 'preflight')
  assert.ok(step?.run, 'coverage plan must execute inheritance and zero-edit preflight')
  const result = spawnSync('bash', ['-e', '-c', step.run], { cwd, env, encoding: 'utf8' })
  output.push(result.stdout, result.stderr)
  if (result.error) throw result.error
  if (result.status !== 0) return false
  return true
}

{
  const steps = jobs['coverage-plan'].steps ?? []
  const setup = steps.findIndex((step) => step.uses?.startsWith('oven-sh/setup-bun@'))
  const guard = steps.findIndex((step) => step.id === 'preflight')
  const check = steps.findIndex((step) => step.run === 'bun run lock-provenance:check')
  const tooling = steps.findIndex((step) => step.id === 'tooling')
  const plan = steps.findIndex((step) => step.id === 'plan')
  assert.ok(setup >= 0 && setup < guard && guard < check && check < tooling && tooling < plan)
  assert.equal(steps[check]?.if, undefined, 'registry provenance must run before any install job')
}

function failedPreflight() {
  const fixture = mkdtempSync(join(tmpdir(), 'ci-preflight-'))
  try {
    mkdirSync(join(fixture, 'config/product'), { recursive: true })
    mkdirSync(join(fixture, 'config/kit'), { recursive: true })
    writeFileSync(
      join(fixture, 'config/kit/bunfig.gates.toml'),
      readFileSync(join(root, 'config/kit/bunfig.gates.toml')),
    )
    symlinkSync(join(root, 'scripts'), join(fixture, 'scripts'), 'dir')
    writeFileSync(join(fixture, 'config/product/inheritance.json'), '{invalid')
    assert.equal(preflight(fixture), false)
    for (const event of ['push', 'pull_request'] as const) {
      const results: Record<string, Result> = { 'coverage-plan': 'failure' }
      for (const id of ['quality', 'coverage', 'coverage-partitions', 'tooling']) {
        assert.equal(enabled(jobs[id], event, results), false, `${id} must not start`)
        results[id] = 'skipped'
      }
      assert.equal(joinVerdict(event, results), 'failure')
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function protectedDriftPreflight() {
  const fixture = mkdtempSync(join(tmpdir(), 'ci-preflight-product-'))
  try {
    const env = Object.fromEntries(
      Object.entries(fixtureEnv(fixture)).filter(
        ([key]) => !key.startsWith('ZERO_EDIT_') && key !== 'GITHUB_REPOSITORY',
      ),
    )
    env.GITHUB_REPOSITORY = 'example/product'
    const git = fixtureGit(fixture, env)
    git('init', '-q')
    mkdirSync(join(fixture, 'config/kit'), { recursive: true })
    mkdirSync(join(fixture, 'scripts/kit'), { recursive: true })
    mkdirSync(join(fixture, 'scripts/kit/lib'))
    mkdirSync(join(fixture, 'config/product'), { recursive: true })
    for (const path of [
      'config/kit/bunfig.gates.toml',
      'scripts/kit/inheritance-preflight.ts',
      'scripts/kit/check-zero-edit-zones.ts',
      'scripts/kit/lib/physical-path.ts',
      'scripts/kit/lib/product-dependabot.ts',
    ]) {
      writeFileSync(join(fixture, path), readFileSync(join(root, path)))
    }
    writeFileSync(join(fixture, 'config/kit/zero-edit-zones.json'), fixtureZones(root))
    copyLoader(root, fixture)
    for (const app of readKitRoster(fixture).apps) {
      const workspace = join(fixture, 'apps', app)
      mkdirSync(workspace, { recursive: true })
      writeFileSync(join(workspace, 'package.json'), '{}\n')
    }
    writeFileSync(join(fixture, 'package.json'), '{"name":"kit"}\n')
    git('add', 'apps', 'config/kit', 'scripts/kit', 'package.json')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'kit tip')
    const base = git('rev-parse', 'HEAD')
    writeFileSync(
      join(fixture, 'config/product/inheritance.json'),
      JSON.stringify({ version: 1, upstreamCommit: base }),
    )
    git('add', 'config/product/inheritance.json')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'product inheritance')

    const cleanOutput: string[] = []
    assert.equal(preflight(fixture, env, cleanOutput), true, cleanOutput.join(''))

    // A Product checkout without its marker fails before any producer, like an unreadable one.
    git('rm', '-q', 'config/product/inheritance.json')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'marker removed')
    const missingOutput: string[] = []
    assert.equal(preflight(fixture, env, missingOutput), false, 'missing marker must fail')
    assert.match(missingOutput.join(''), /cannot classify repo \(no marker/)
    mkdirSync(join(fixture, 'config/product'), { recursive: true })
    writeFileSync(
      join(fixture, 'config/product/inheritance.json'),
      JSON.stringify({ version: 1, upstreamCommit: base }),
    )
    git('add', 'config/product/inheritance.json')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'marker restored')

    writeFileSync(join(fixture, 'package.json'), '{"name":"product-drift"}\n')
    git('add', 'package.json')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'protected drift')
    const output: string[] = []
    assert.equal(
      preflight(fixture, env, output),
      false,
      'protected drift must fail before coverage planning or install jobs',
    )
    assert.match(output.join(''), new RegExp(`inheritance upstreamCommit=${base}`))
    assert.match(output.join(''), /FORBIDDEN package\.json/)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function coverageParticipation() {
  const results = { 'coverage-plan': 'success' } as const
  const producers = [
    ['coverage', 'groups'],
    ['coverage-partitions', 'parts'],
  ] as const
  for (const [id, output] of producers) {
    const job = jobs[id]
    const selected = '[{}]'
    assert.equal(enabled(job, 'pull_request', results, '', { [output]: selected }), true, id)
    assert.equal(enabled(job, 'pull_request', results, '', { [output]: '[]' }), false, id)
    assert.equal(enabled(job, 'pull_request', results, '', { [output]: '' }), true, id)
    assert.equal(
      enabled(job, 'pull_request', results, '', { [output]: selected, draft: true }),
      false,
      id,
    )
    for (const event of ['push', 'workflow_dispatch'] as const) {
      assert.equal(enabled(job, event, results, '', { [output]: '[]' }), id === 'coverage', id)
      assert.equal(enabled(job, event, results, '', { [output]: selected }), true, id)
    }
    assert.equal(enabled(job, 'push', { 'coverage-plan': 'failure' }), false, id)
  }
}

function coverageJoinArguments(event: 'push' | 'pull_request', results: Record<string, Result>) {
  assert.deepEqual(rootJoin(event, results, 'true'), [
    'run',
    'validate:full',
    '--',
    '--ci-join',
    '/fixture with spaces/root-receipts',
    '--producers-result',
    'success',
    '--coverage-result',
    results.coverage,
    '--parts-result',
    results['coverage-partitions'],
  ])
}

function successfulPreflight() {
  const output: string[] = []
  assert.equal(preflight(root, invocationEnv(), output), true, output.join(''))
  // The Tooling jobs and the join read the plan job's output: it carries the selection step's
  // decision, whichever it is.
  const toolingOutput = jobs['coverage-plan'].outputs?.tooling
  assert.ok(toolingOutput, 'coverage-plan must output the tooling selection')
  for (const run of ['true', 'false']) {
    assert.equal(evaluate(toolingOutput, { steps: { tooling: { outputs: { run } } } }, true), run)
  }
  for (const event of ['push', 'pull_request'] as const) {
    const results: Record<string, Result> = { 'coverage-plan': 'success' }
    for (const id of ['quality', 'coverage']) {
      assert.equal(enabled(jobs[id], event, results), true, `${id} must start`)
      results[id] = 'success'
    }
    assert.equal(enabled(jobs.tooling, event, results, 'true'), true)
    results.tooling = 'success'
    results['coverage-partitions'] = 'success'
    for (const [coverage, parts] of [
      ['success', 'success'],
      ['skipped', 'success'],
      ['success', 'skipped'],
      ['skipped', 'skipped'],
      ['failure', 'cancelled'],
      ['cancelled', 'failure'],
    ] as const) {
      coverageJoinArguments(event, { ...results, coverage, 'coverage-partitions': parts })
    }
    toolingProducer(event, results)
    outerProofProducer(event, results)
    for (const id of ['coverage-plan', 'quality']) {
      for (const result of ['failure', 'skipped', 'cancelled'] as const) {
        assert.equal(
          joinVerdict(event, { ...results, [id]: result }, 'true'),
          'failure',
          `${id}: ${result}`,
        )
      }
    }
  }
}

// ADR-0024 D5: a pull request skips unselected Tooling jobs; a push starts them.
function toolingProducer(event: 'push' | 'pull_request', results: Record<string, Result>) {
  assert.equal(enabled(jobs.tooling, event, results, 'false'), event === 'push')
  for (const invalid of ['', 'invalid']) {
    assert.equal(enabled(jobs.tooling, event, results, invalid), event === 'push', invalid)
  }
  const toolingStep = jobs.tooling.steps?.find((step) => step.name === 'Validate tooling')
  assert.ok(toolingStep?.if, 'tooling execution must be conditional')
  const matrix = { shard: { id: 'tooling-1', index: '1', count: '4' } }
  assert.equal(
    evaluate(toolingStep.if, { ...context(event, results, 'true'), matrix }, true),
    'true',
  )
  assert.equal(
    evaluate(toolingStep.if, { ...context(event, results, 'false'), matrix }, true),
    'false',
  )
  const toolingJoin = jobs.ci.steps?.find((step) => step.name === 'Join Tooling receipts')
  assert.ok(toolingJoin?.if && toolingJoin.env?.PRODUCERS_RESULT)
  assert.equal(evaluate(toolingJoin.if, context(event, results, 'true'), false), 'true')
  assert.equal(evaluate(toolingJoin.if, context(event, results, 'false'), false), 'false')
  for (const result of ['failure', 'skipped', 'cancelled'] as const) {
    assert.equal(joinVerdict(event, { ...results, tooling: result }, 'true'), 'failure')
    assert.equal(
      joinVerdict(event, { ...results, tooling: result }, 'false'),
      result === 'skipped' && event === 'pull_request' ? 'success' : 'failure',
      `${event}: tooling ${result}, selection false`,
    )
    // Actions compares strings without case; the join takes only the exact spelling.
    for (const invalid of ['', 'invalid', 'FALSE', 'True']) {
      assert.equal(joinVerdict(event, { ...results, tooling: result }, invalid), 'failure')
    }
    assert.equal(
      evaluate(
        toolingJoin.env.PRODUCERS_RESULT,
        context(event, { ...results, tooling: result }, 'true'),
        false,
      ),
      'failure',
    )
  }
  for (const invalid of ['invalid', 'FALSE', 'True']) {
    assert.equal(joinVerdict(event, results, invalid), 'failure', invalid)
  }
  assert.equal(joinVerdict(event, results, 'false'), 'success')
  assert.equal(joinVerdict(event, results), 'failure')
  toolingLaneCommands(event, results)
}

// Replay the workflow's commands and evaluated environment, not just the matrix descriptors.
function toolingLaneCommands(event: 'push' | 'pull_request', results: Record<string, Result>) {
  const shardStep = jobs.tooling.steps?.find((step) => step.name === 'Validate tooling')
  const joinStep = jobs.ci.steps?.find((step) => step.name === 'Join Tooling receipts')
  assert.ok(shardStep?.run && shardStep.env && joinStep?.run && joinStep.env)
  const runnerTemp = mkdtempSync(join(tmpdir(), 'ci-tooling-lane-'))
  try {
    const receipts = join(runnerTemp, 'tooling-receipts')
    for (const role of ['kit', 'product']) {
      const recipe =
        role === 'kit' ? ['validate:tooling', '--'] : ['validate:full', '--', '--product-contract']
      const count = String(toolingShards(role).length)
      const plan = { outerProofRole: role }
      const shard = {
        ...context(event, results, 'true', plan),
        matrix: { shard: { index: '2', count } },
      }
      const shardEnv: Record<string, string> = Object.fromEntries(
        Object.entries(shardStep.env).map(([key, value]) => [key, evaluate(value, shard, true)]),
      )
      // The probes inherit this step's environment, and TREE_ROLE changes how Root packs coverage:
      // the step must leave the runner's own value alone.
      const guarded: string = `bun() {
  [ "$(printenv TREE_ROLE)" = ambient ] || { echo 'the step gives its probes a TREE_ROLE' >&2; return 1; }
  printf '%s\\0' "$@"
}
${shardStep.run}`
      const inherited = { TREE_ROLE: 'ambient', ...shardEnv }
      assert.deepEqual(replayRun(guarded, shard, runnerTemp, inherited), [
        'run',
        ...recipe,
        '--ci-tooling-shard',
        `2/${count}`,
        '--receipt',
        join(receipts, 'tooling-2.json'),
      ])
      for (const tooling of ['success', 'failure'] as const) {
        const scope = context(event, { ...results, tooling }, 'true', plan)
        const env: Record<string, string> = Object.fromEntries(
          Object.entries(joinStep.env).map(([key, value]) => [key, evaluate(value, scope, false)]),
        )
        assert.deepEqual(replayRun(joinStep.run, scope, runnerTemp, env), [
          'run',
          ...recipe,
          '--ci-tooling-join',
          receipts,
          '--producers-result',
          tooling,
        ])
      }
    }
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true })
  }
}

function replayRun(
  run: string,
  scope: Record<string, Value>,
  runnerTemp: string,
  env: Record<string, string> = {},
): string[] {
  const script = run.replace(/\$\{\{([^}]*)\}\}/g, (_, expression: string) =>
    evaluate(expression, scope, true),
  )
  const result = spawnSync('bash', ['-euc', `bun() { printf '%s\\0' "$@"; }\n${script}`], {
    // Replayed jobs must not inherit the caller's push ref or write to its step summary.
    env: { PATH: process.env.PATH, RUNNER_TEMP: runnerTemp, ...env },
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.split('\0').slice(0, -1)
}

const hostedScope = (role: string) => (role === 'kit' ? 'full' : 'product-contract')
const toolingShards = (role: string) => {
  const count = role === 'kit' ? 4 : 2
  return Array.from({ length: count }, (_, offset) => ({
    index: offset + 1,
    count,
    id: `tooling-${offset + 1}`,
  }))
}

function runPlanStep(
  selection: string,
  role: string,
  {
    event = 'push',
    outerProof,
    groups = [],
    parts = [],
    planRole = role,
    toolingScope = hostedScope(role),
  }: {
    event?: WorkflowEvent
    outerProof?: string
    groups?: { id: string; workspaces: string[] }[]
    parts?: { id: string; workspace: string; count: number; indices: number[] }[]
    planRole?: string
    toolingScope?: string
  } = {},
) {
  const plan = jobs['coverage-plan'].steps?.find(({ id }) => id === 'plan')
  assert.ok(plan?.run && plan.env?.TOOLING_SELECTION)
  // Replay the workflow's actual plan shell; only stub the upstream CLI inputs.
  const temp = mkdtempSync(join(tmpdir(), 'ci-tooling-matrix-'))
  try {
    const path = join(temp, 'output')
    const inputs = `
      bun() {
        case "$*" in
          "run validate:full -- --coverage-plan") printf '%s\\n' "$COVERAGE_GROUPS" ;;
          "run validate:full -- --coverage-parts-plan") printf '%s\\n' "$COVERAGE_PARTS" ;;
          "run validate:tooling -- --plan"|"run validate:full -- --product-contract --plan") printf '%s\\n' "$TOOLING_PLAN" ;;
          *scripts/kit/resolve-tree-identity.ts) printf 'mode=%s identity=fixture\\n' "$FIXTURE_ROLE" ;;
          *"scripts/kit/select-outer-proof.ts "*)
            if [ -n "$PROOF_FIXTURE" ]; then printf '%s\\n' "$PROOF_FIXTURE"; else command bun "$@"; fi ;;
          *) command bun "$@" ;;
        esac
      }
    `
    const result = spawnSync('bash', ['-euc', inputs + plan.run], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...invocationEnv(),
        GITHUB_EVENT_NAME: event,
        GITHUB_REF: event === 'push' ? 'refs/heads/main' : 'refs/pull/1/merge',
        GITHUB_OUTPUT: path,
        PROOF_FIXTURE: outerProof ?? '',
        TOOLING_SELECTION: evaluate(
          plan.env.TOOLING_SELECTION,
          { steps: { tooling: { outputs: { run: selection } } } },
          true,
        ),
        FIXTURE_ROLE: role,
        COVERAGE_GROUPS: JSON.stringify(groups),
        COVERAGE_PARTS: JSON.stringify(parts),
        TOOLING_PLAN: JSON.stringify({
          toolingScope,
          toolingShards: toolingShards(planRole),
        }),
      },
    })
    const outputs =
      result.status === 0
        ? Object.fromEntries(
            readFileSync(path, 'utf8')
              .trimEnd()
              .split('\n')
              .map((line) => line.split('=')),
          )
        : {}
    return { result, outputs }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function plannedToolingMatrix(
  selection: string,
  role: string,
  outerProof: string,
  toolingScope: string = hostedScope(role),
) {
  const { result, outputs } = runPlanStep(selection, role, {
    event: 'pull_request',
    outerProof,
    toolingScope,
  })
  const proofOutput = jobs['coverage-plan'].outputs?.['outer-proof']
  assert.ok(proofOutput)
  assert.equal(evaluate(proofOutput, { steps: { plan: { outputs } } }, true), outerProof)
  const output = jobs['coverage-plan'].outputs?.['tooling-matrix']
  const expression = jobs.tooling.strategy?.matrix?.shard
  assert.ok(output && expression)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(outputs['tooling-shards'], JSON.stringify(toolingShards(role)))
  const matrix = evaluate(output, { steps: { plan: { outputs } } }, true)
  const source = expression.match(/^\$\{\{\s*fromJson\(([^)]+)\)\s*\}\}$/i)?.[1]
  assert.ok(source)
  const matrixInput = evaluate(
    source,
    { needs: { 'coverage-plan': { outputs: { 'tooling-matrix': matrix } } } },
    true,
  )
  return JSON.parse(matrixInput) as unknown
}

function kitJobBudget() {
  const jobIds = ['ci', 'coverage', 'coverage-partitions', 'coverage-plan', 'quality', 'tooling']
  assert.deepEqual(Object.keys(jobs).sort(), jobIds)
  assert.deepEqual(Object.keys(countCiJobs('push', [], [], true, []).jobs).sort(), jobIds)
  const sampleGroups = [{ id: 'one' }]
  const sampleParts = [{ indices: [1, 2] }]
  const sampleMatrix = [{ id: 'tooling-1' }]
  for (const ref of ['refs/heads/main', 'refs/heads/staging']) {
    assert.equal(
      countCiJobs('push', sampleGroups, sampleParts, true, sampleMatrix, 'product', ref).total,
      3,
    )
    assert.equal(
      countCiJobs('push', sampleGroups, sampleParts, true, sampleMatrix, 'kit', ref).total,
      8,
    )
  }
  assert.equal(
    countCiJobs('workflow_dispatch', sampleGroups, sampleParts, true, sampleMatrix, 'product')
      .total,
    8,
  )
  assert.equal(
    countCiJobs('pull_request', sampleGroups, sampleParts, true, sampleMatrix, 'product').total,
    8,
  )
  for (const id of ['coverage', 'coverage-partitions', 'tooling']) {
    for (const role of ['kit', 'product']) {
      assert.equal(
        enabled(jobs[id], 'push', { 'coverage-plan': 'success' }, 'true', {
          outerProofRole: role,
        }),
        role === 'kit',
        `${id}: push ${role}`,
      )
    }
  }
  for (const id of jobIds) {
    const allSuccess: Record<string, Result> = {
      'coverage-plan': 'success',
      quality: 'success',
      coverage: 'success',
      'coverage-partitions': 'success',
      tooling: 'success',
    }
    assert.equal(
      enabled(jobs[id], 'workflow_dispatch', allSuccess, 'true', {
        outerProofRole: 'product',
        groups: '[{}]',
        parts: '[{}]',
      }),
      true,
      `${id}: Product dispatch`,
    )
    for (const ref of ['refs/heads/main', 'refs/heads/staging']) {
      const scope = context('push', allSuccess, 'true', { outerProofRole: 'kit' })
      scope.github = { event_name: 'push', ref }
      assert.equal(
        evaluate(`!!(${jobs[id].if ?? 'true'})`, scope, true),
        'true',
        `${id}: Kit ${ref}`,
      )
    }
  }
  const results: Record<string, Result> = {
    'coverage-plan': 'success',
    quality: 'success',
    coverage: 'skipped',
    'coverage-partitions': 'skipped',
    tooling: 'skipped',
  }
  const producer = jobs.ci.steps?.find((step) => step.name === 'Join Root receipts')?.env
    ?.PRODUCERS_RESULT
  assert.ok(producer)
  for (const ref of ['refs/heads/main', 'refs/heads/staging']) {
    const scope = context('push', results, 'true', { outerProofRole: 'product' })
    scope.github = { event_name: 'push', ref }
    assert.equal(evaluate(producer, scope, false), 'success')
    for (const failed of ['coverage-plan', 'quality', 'tooling']) {
      const bad = context('push', { ...results, [failed]: 'failure' }, 'true', {
        outerProofRole: 'product',
      })
      bad.github = { event_name: 'push', ref }
      assert.equal(evaluate(producer, bad, false), 'failure', failed)
    }
  }
  for (const id of ['ci', 'coverage-plan', 'quality']) {
    assert.equal(jobs[id].strategy?.matrix, undefined, `${id} must be a single job`)
  }
  assert.deepEqual(jobs.coverage.strategy?.matrix, {
    group: `\${{ fromJson(needs.coverage-plan.outputs.groups) }}`,
  })
  const partitions = jobs['coverage-partitions']
  assert.deepEqual(partitions.strategy?.matrix, {
    partition: `\${{ fromJson(needs.coverage-plan.outputs.parts) }}`,
  })
  assert.equal(partitions.uses, './.github/workflows/coverage-app.yml')
  assert.equal(partitions.with?.indices, `\${{ toJson(matrix.partition.indices) }}`)
  assert.deepEqual(Object.keys(appWorkflow.jobs).sort(), ['merge', 'part'])
  assert.deepEqual(appWorkflow.jobs.part.strategy?.matrix, {
    index: `\${{ fromJson(inputs.indices) }}`,
  })
  assert.equal(appWorkflow.jobs.merge.strategy?.matrix, undefined)
  assert.deepEqual(dependencies(appWorkflow.jobs.merge), ['part'])
  // A second matrix axis would multiply the Tooling jobs the counter takes from `tooling-matrix`.
  assert.deepEqual(jobs.tooling.strategy?.matrix, {
    shard: `\${{ fromJson(needs.coverage-plan.outputs.tooling-matrix) }}`,
  })

  checkJobCounts()
}

function checkJobCounts() {
  // Synthetic boundary: six groups and a two-part App fill the 20-job Kit budget exactly.
  const groups = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `coverage-${index + 1}`,
      workspaces: [`packages/fixture-${index + 1}`],
    }))
  const parts = [
    { id: 'apps__example-api', workspace: 'apps/example-api', count: 2, indices: [1, 2] },
  ]
  if (kit) {
    const full = runPlanStep('true', 'kit', { groups: groups(6), parts }).result
    assert.equal(full.status, 0, full.stderr)
    const dispatch = runPlanStep('true', 'kit', {
      event: 'workflow_dispatch',
      groups: groups(4),
      parts,
    })
    assert.equal(dispatch.result.status, 0, dispatch.result.stderr)
    assert.equal(dispatch.outputs['outer-proof'], 'true')
    assert.equal(full.stdout.trim(), 'CI job budget: 20 jobs')
    const overLimit = runPlanStep('true', 'kit', { groups: groups(7), parts }).result
    assert.equal(overLimit.status, 1, overLimit.stderr)
    assert.match(overLimit.stderr, /21 jobs.*limit of 20/)
    for (const kind of [
      'coverage-plan=1',
      'quality=1',
      'coverage=7',
      'coverage-partitions=3',
      'tooling=8',
      'ci=1',
    ]) {
      assert.ok(overLimit.stderr.includes(kind), overLimit.stderr)
    }
    assert.match(overLimit.stderr, /go-silex\/unkillable-kit#401/)
  }

  // Product pushes count their light graph; Product PRs are not held to the Kit limit.
  const product = runPlanStep('true', 'product', { groups: groups(12), parts }).result
  assert.equal(product.status, 0, product.stderr)
  assert.equal(product.stdout.trim(), 'CI job budget: 3 jobs')
  const productPr = runPlanStep('true', 'product', {
    event: 'pull_request',
    groups: groups(12),
    parts,
  }).result
  assert.equal(productPr.status, 0, productPr.stderr)
  assert.equal(productPr.stdout.trim(), 'CI job budget: 20 jobs')

  // Each part above six adds one Root job; the merge per App is unchanged.
  for (const [count, selection, rootJobs] of [
    [5, 'false', 16],
    [6, 'false', 17],
    [7, 'false', 18],
    [8, 'false', 19],
    [6, 'true', 19],
    [8, 'true', 21],
  ] as const) {
    // ADR-0023: three ordinary groups, two partitioned Apps and a separate Tooling lane.
    const prParts = [
      { id: 'apps__fixture-web', workspace: 'apps/fixture-web', count: 3, indices: [1, 2, 3] },
      {
        id: 'apps__fixture-api',
        workspace: 'apps/fixture-api',
        count,
        indices: Array.from({ length: count }, (_, index) => index + 1),
      },
    ]
    const { result } = runPlanStep(selection, 'product', {
      event: 'pull_request',
      groups: groups(3),
      parts: prParts,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `CI job budget: ${rootJobs} jobs`)
  }

  if (!kit) return
  for (const outerProof of ['false', 'core']) {
    const pr = runPlanStep('false', 'kit', { event: 'pull_request', outerProof }).result
    assert.equal(pr.status, 0, pr.stderr)
    assert.equal(pr.stdout.trim(), 'CI job budget: 3 jobs', `${outerProof} adds no job`)
  }
  const push = runPlanStep('false', 'kit', { groups: groups(3), parts }).result
  assert.equal(push.status, 0, push.stderr)
  assert.equal(push.stdout.trim(), 'CI job budget: 17 jobs')
}

function outerProofProducer(event: 'push' | 'pull_request', results: Record<string, Result>) {
  assert.ok(!dependencies(jobs.ci).includes('outer-proof'))
  const join = jobs.ci.steps?.find(({ name }) => name === 'Join outer proof receipts')
  assert.ok(join?.if)
  for (const [outerProof, result, runs] of [
    ['true', 'success', 'true'],
    ['true', 'failure', 'false'],
    ['true', 'skipped', 'false'],
    ['true', 'cancelled', 'false'],
    ['false', 'success', 'false'],
  ] as const) {
    const github = context(event, { ...results, tooling: result }, 'false', { outerProof })
    assert.equal(evaluate(join.if, github, false), runs)
    if (outerProof === 'true') {
      assert.equal(enabled(jobs.tooling, event, results, 'false', { outerProof }), true)
      assert.equal(
        joinVerdict(event, { ...results, tooling: result }, 'false', { outerProof }),
        result === 'success' ? 'success' : 'failure',
      )
    }
  }
  for (const outerProof of ['', 'True', 'False', 'Core', 'invalid']) {
    assert.equal(joinVerdict(event, results, 'true', { outerProof }), 'failure')
  }
  assert.equal(joinVerdict(event, results, 'true', { outerProof: 'core' }), 'success')
  assert.equal(
    joinVerdict(event, { ...results, quality: 'failure' }, 'true', { outerProof: 'core' }),
    'failure',
  )
  const coreStep = jobs.quality.steps?.find(
    ({ name }) => name === 'Prove the all-omitted Product core',
  )
  assert.ok(coreStep?.if)
  for (const outerProof of ['true', 'core', 'false']) {
    assert.equal(
      evaluate(coreStep.if, context(event, results, 'true', { outerProof }), true),
      String(outerProof === 'core'),
      `Core proof step with outer-proof=${outerProof}`,
    )
  }
  assert.equal(
    joinVerdict(event, results, 'true', { outerProof: 'true', outerProofRole: 'product' }),
    'failure',
  )
  const proofStep = jobs.tooling.steps?.find(
    ({ name }) => name === 'Run the all-omitted Product shard',
  )
  const toolingStep = jobs.tooling.steps?.find(({ name }) => name === 'Validate tooling')
  assert.ok(proofStep?.if && toolingStep?.if)
  const selectedKit = context(event, results, 'true', { outerProof: 'true' })
  for (const proof of ['', 'core']) {
    const scope: Record<string, Value> = {
      ...selectedKit,
      matrix: { shard: proof ? { proof } : {} },
    }
    assert.equal(evaluate(proofStep.if, scope, true), String(!!proof))
    assert.equal(evaluate(toolingStep.if, scope, true), String(!proof))
  }
}

function proofSelectionGuard() {
  const step = jobs.tooling.steps?.find(({ name }) => name === 'Validate selection')
  assert.ok(step?.run)
  // Extract the literal trust-boundary allowlists, not a second hand-written fixture.
  const matrix = step.run.match(
    /case "\$TREE_ROLE:\$SHARD_ID:\$SHARD_INDEX:\$SHARD_COUNT:\$PROOF_SHARD" in\s+([^\n]+)\) ;;/,
  )
  const proofAllowlist = step.run.match(
    /case "\$OUTER_PROOF_SELECTION:\$TREE_ROLE:\$PROOF_SHARD" in\s+([^\n]+)\) ;;/,
  )
  assert.ok(matrix && proofAllowlist, 'matrix guard must expose its literal allowlists')
  const shardGuard = (role: 'kit' | 'product', count: number) =>
    Array.from({ length: count }, (_, offset) => {
      const index = offset + 1
      return `${role}:tooling-${index}:${index}:${count}:`
    })
  const expectedPlan = [...shardGuard('kit', 4), ...shardGuard('product', 2)]
  assert.deepEqual(
    matrix[1].split('|').sort(),
    [...new Set(expectedPlan)].sort(),
    'tooling guard differs from planner',
  )
  if (outerProofShards)
    assert.deepEqual(
      proofAllowlist[1].split('|').sort(),
      outerProofShards.map((shard) => `true:kit:${shard}`).sort(),
      'proof guard differs from inventory',
    )
  for (const [selection, role, id, index, count, proof, expected] of [
    ['true', 'kit', 'proof-core', '', '', 'core', 0],
    ['true', 'kit', 'proof-unexpected', '', '', 'unexpected', 1],
    ['true', 'kit', 'proof-core', '1', '4', 'core', 1],
    ['true', 'kit', 'proof-parts', '', '', 'core', 1],
    ['true', 'product', 'proof-core', '', '', 'core', 1],
    ['false', 'kit', 'proof-core', '', '', 'core', 1],
    ['true', 'kit', 'proof-coverage', '', '', 'coverage', 1],
    ['false', 'kit', 'tooling-1', '1', '4', '', 0],
    ['true', 'kit', 'tooling-4', '4', '4', '', 0],
    ['true', 'product', 'tooling-1', '1', '2', '', 0],
    ['true', 'product', 'tooling-2', '2', '2', '', 0],
    ['true', 'product', 'tooling-1', '1', '4', '', 1],
    ['true', 'product', 'tooling-4', '4', '4', '', 1],
    ['true', 'kit', 'proof-tooling-2', '', '', 'tooling-2', 0],
    ['true', 'kit', 'proof-tooling-3', '', '', 'tooling-3', 1],
    ['true', 'kit', 'proof-tooling-4', '', '', 'tooling-4', 1],
    ['true', 'kit', 'proof-tooling-3-4', '', '', 'tooling-3-4', 1],
    ['true', 'kit', 'tooling-1', '1', '2', '', 1],
    ['true', 'kit', 'tooling-1', '1', '3', '', 1],
    ['true', 'product', 'tooling-1', '1', '3', '', 1],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-euc', step.run], {
      encoding: 'utf8',
      env: {
        ...invocationEnv(),
        TOOLING_SELECTION: 'true',
        OUTER_PROOF_SELECTION: selection,
        TREE_ROLE: role,
        SHARD_ID: id,
        SHARD_INDEX: index,
        SHARD_COUNT: count,
        PROOF_SHARD: proof,
      },
    })
    assert.equal(
      result.status,
      expected,
      `${selection}:${role}:${id}:${index}:${count}:${proof}: ${result.stderr}`,
    )
  }
}

function outerProofDiffs() {
  const tree = mkdtempSync(join(tmpdir(), 'ci-proof-diff-'))
  const env = fixtureEnv(tree)
  const git = fixtureGit(tree, env)
  const payload = join(tree, 'event.json')
  const selector = join(import.meta.dirname, 'select-outer-proof.ts')
  const put = (path: string) => {
    const target = join(tree, path)
    mkdirSync(resolve(target, '..'), { recursive: true })
    writeFileSync(target, 'fixture\n')
  }
  const moved = 'scripts/kit/proof-input.ts'
  try {
    git('init', '-b', 'main')
    put(moved)
    git('add', '--', moved)
    git('commit', '-m', 'base')
    const base = git('rev-parse', 'HEAD')
    const prRef = 'refs/pull/1/merge'
    function select(event: string, role: string, ref: string, sha = git('rev-parse', 'HEAD')) {
      return spawnSync(process.execPath, [...gateFlags(root), '--no-install', selector, role], {
        cwd: tree,
        encoding: 'utf8',
        env: {
          ...env,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          GITHUB_SHA: sha,
          GITHUB_EVENT_PATH: payload,
        },
      })
    }
    function merge(head: string, advance = false) {
      git('switch', '--detach', base)
      if (advance) git('commit', '--allow-empty', '-m', 'base advanced')
      git('merge', '--no-ff', '--no-edit', head)
      writeFileSync(
        payload,
        JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
      )
    }
    for (const [paths, expected] of [
      [[], 'false'],
      [['docs/kit/fixture.md', 'README.md'], 'false'],
      [['packages/ui/src/fixture.ts', 'docs/kit/fixture.md', 'README.md'], 'core'],
      [['packages/config/fixture.mts'], 'core'],
      [['apps/example-api/src/fixture.ts'], 'core'],
      [['knip.ts'], 'core'],
      [['scripts/kit/fixture.ts'], 'true'],
      [['.github/workflows/fixture.yml'], 'true'],
      [['config/kit/zero-edit-zones.json'], 'true'],
      [['package.json'], 'true'],
      [['bun.lock'], 'true'],
    ] as const) {
      git('switch', '--detach', base)
      for (const path of paths) put(path)
      if (paths.length) git('add', '--', ...paths)
      git('commit', '--allow-empty', '-m', 'PR head')
      const head = git('rev-parse', 'HEAD')
      merge(head)
      const result = select('pull_request', 'kit', prRef)
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout.trim(), expected, paths.join(', '))
      if (paths.length === 0) {
        merge(head, true)
        assert.equal(select('pull_request', 'kit', prRef).stdout.trim(), 'true')
      }
    }
    git('switch', '--detach', base)
    git('mv', moved, 'moved.ts')
    git('commit', '-m', 'rename out of Kit tooling')
    merge(git('rev-parse', 'HEAD'))
    assert.equal(select('pull_request', 'kit', prRef).stdout.trim(), 'true')
    assert.equal(select('pull_request', 'product', prRef).stdout.trim(), 'false')
    assert.notEqual(select('pull_request', 'kit', prRef, base).status, 0)
    assert.equal(select('push', 'kit', 'refs/heads/main').stdout.trim(), 'true')
    assert.equal(select('push', 'kit', 'refs/heads/staging').stdout.trim(), 'false')
    assert.equal(select('push', 'product', 'refs/heads/main').stdout.trim(), 'false')
    assert.equal(select('workflow_dispatch', 'kit', 'refs/heads/topic').stdout.trim(), 'true')
    assert.equal(select('workflow_dispatch', 'product', 'refs/heads/topic').stdout.trim(), 'false')
  } finally {
    rmSync(tree, { recursive: true, force: true })
  }
}

function outerProofParticipation(outerProofShards: readonly string[]) {
  for (const [selection, outerProof] of [
    ['true', 'true'],
    ['false', 'true'],
    ['true', 'false'],
    ['false', 'false'],
  ] as const) {
    assert.deepEqual(plannedToolingMatrix(selection, 'kit', outerProof), [
      ...(selection === 'true' ? toolingShards('kit') : []),
      ...(outerProof === 'true'
        ? outerProofShards.map((proof) => ({ id: `proof-${proof}`, proof }))
        : []),
    ])
    assert.notEqual(runPlanStep(selection, 'kit', { planRole: 'product' }).result.status, 0)
  }
  assert.notEqual(
    runPlanStep('true', 'kit', { event: 'pull_request', toolingScope: 'product-compat' }).result
      .status,
    0,
  )
  assert.notEqual(runPlanStep('true', 'kit', { outerProof: 'TRUE' }).result.status, 0)
  outerProofDiffs()
  function assertProofDiagnostics() {
    const fixture = mkdtempSync(join(tmpdir(), 'ci-proof-kit-'))
    const bin = join(fixture, 'bin')
    const temp = join(fixture, '::cleanup%##[text\r\nnext')
    try {
      mkdirSync(join(fixture, 'config/kit'), { recursive: true })
      writeFileSync(
        join(fixture, 'config/kit/zero-edit-zones.json'),
        JSON.stringify({ version: 1, kit_origin_allowlist: ['go-silex/unkillable-kit'] }),
      )
      mkdirSync(bin)
      mkdirSync(temp)
      const script = join(root, 'scripts/kit/outer-proof.ts')
      const hostile = '::sample%##[text\r\nnext'
      const refused = spawnSync(process.execPath, ['--no-env-file', script], {
        cwd: fixture,
        env: { ...invocationEnv(), GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: hostile },
        encoding: 'utf8',
      })
      assert.equal(refused.status, 1)
      assert.match(refused.stderr, /cannot classify repo/)
      assert.ok(refused.stderr.includes(':\\:sample%#\\#[text\\r\\nnext'))
      assert.equal(refused.stderr.trimEnd().split('\n').length, 1)
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh
if [ "\${FAIL_CLEANUP:-}" = 1 ]; then
  for dir in "$TMPDIR"/kit-outer-proof-*; do
    [ -d "$dir" ] || continue
    mkdir "$dir/locked"
    touch "$dir/locked/file"
    chmod 000 "$dir/locked"
  done
fi
printf '%s\\r\\n%s\\n' '::sample%##[text' 'next' >&2
exit 1
`,
        { mode: 0o755 },
      )
      function assertGitFailure(failCleanup: boolean) {
        const failedGit = spawnSync(process.execPath, ['--no-env-file', script], {
          cwd: fixture,
          env: {
            ...invocationEnv(),
            GITHUB_ACTIONS: 'true',
            GITHUB_REPOSITORY: 'go-silex/unkillable-kit',
            PATH: `${bin}:${process.env.PATH}`,
            TMPDIR: temp,
            ...(failCleanup ? { FAIL_CLEANUP: '1' } : {}),
          },
          encoding: 'utf8',
        })
        assert.equal(failedGit.status, 1)
        const lines = failedGit.stderr.trimEnd().split('\n')
        assert.ok(lines[0].includes(':\\:sample%#\\#[text\\r\\nnext'), failedGit.stderr)
        assert.ok(!failedGit.stderr.includes('::sample%##['))
        assert.equal(lines.length, failCleanup ? 2 : 1, failedGit.stderr)
        if (failCleanup) {
          assert.match(lines[1], /EACCES/)
          assert.ok(lines[1].includes(':\\:cleanup%#\\#[text\\r\\nnext'))
        }
      }
      assertGitFailure(false)
      // Root can remove mode-000 directories, so the cleanup fault cannot be induced for it.
      if (process.getuid?.() !== 0) assertGitFailure(true)
    } finally {
      for (const entry of readdirSync(temp)) {
        const locked = join(temp, entry, 'locked')
        if (existsSync(locked)) chmodSync(locked, 0o700)
      }
      rmSync(fixture, { recursive: true, force: true })
    }
  }
  assertProofDiagnostics()
  assertProofOptionalSuites(outerProofShards)
}

/**
 * Runs the hosted Tooling shards of the real outer proof against a stand-in Product whose scripts
 * record their launch. Only the construction of the omitted checkout is replaced.
 */
function assertProofOptionalSuites(shards: readonly string[]) {
  const optional = productPushToolingTasks.filter(
    (task) => !productContractToolingTasks.includes(task),
  )
  const fixture = mkdtempSync(join(tmpdir(), 'ci-proof-suites-'))
  try {
    const product = join(fixture, 'product')
    mkdirSync(join(product, 'config/kit'), { recursive: true })
    mkdirSync(join(product, 'scripts/kit'), { recursive: true })
    writeFileSync(join(product, 'config/kit/bunfig.gates.toml'), '')
    writeFileSync(join(product, 'scripts/kit/ci-install.ts'), '')
    writeFileSync(
      join(product, 'gate.ts'),
      `if (process.argv.includes('--plan')) {
  const toolingShards = [1, 2].map((index) => ({ index, count: 2 }))
  console.log(JSON.stringify({ toolingScope: 'product-contract', toolingShards }))
}
`,
    )
    writeFileSync(
      join(product, 'package.json'),
      JSON.stringify({
        scripts: {
          'validate:full': 'bun --no-env-file gate.ts',
          ...Object.fromEntries(
            optional.map((task) => [
              task,
              `echo ${task} >> "$PROOF_RAN" && [ "$PROOF_FAIL" != ${task} ]`,
            ]),
          ),
        },
      }),
    )
    const preload = join(fixture, 'preload.ts')
    writeFileSync(
      preload,
      `import { readFileSync } from 'node:fs'
const standIn = ${JSON.stringify(`
import { cpSync } from 'node:fs'
export function createOmittedProduct(_source, tree) {
  cpSync(${JSON.stringify(product)}, tree, { recursive: true })
  return 'fixture'
}
`)}
Bun.plugin({
  name: 'stand-in-product',
  setup(build) {
    build.onLoad({ filter: /outer-proof-checkout\\.ts$/ }, ({ path }) => ({
      loader: 'ts',
      contents:
        readFileSync(path, 'utf8').replace(
          'export function createOmittedProduct(',
          'function clonedProduct(',
        ) + standIn,
    }))
  },
})
`,
    )
    const ran = join(fixture, 'ran')
    const prove = (failing: string) => {
      writeFileSync(ran, '')
      const results = shards
        .filter((shard) => shard.startsWith('tooling-'))
        .map((shard) =>
          spawnSync(
            process.execPath,
            [
              '--no-env-file',
              '--preload',
              preload,
              join(root, 'scripts/kit/outer-proof.ts'),
              '--shard',
              shard,
              join(fixture, `out-${failing ? 'failed' : 'passed'}-${shard}`),
            ],
            {
              cwd: root,
              env: {
                ...invocationEnv(),
                GITHUB_ACTIONS: 'true',
                GITHUB_REPOSITORY: 'go-silex/unkillable-kit',
                TMPDIR: fixture,
                PROOF_RAN: ran,
                PROOF_FAIL: failing,
              },
              encoding: 'utf8',
            },
          ),
        )
      return {
        statuses: results.map(({ status }) => status).sort(),
        output: results.map(({ stdout, stderr }) => stdout + stderr).join('\n'),
        ran: readFileSync(ran, 'utf8').split('\n').filter(Boolean).sort(),
      }
    }
    const passed = prove('')
    assert.deepEqual(passed.statuses, [0, 0], passed.output)
    assert.deepEqual(passed.ran, [...optional].sort(), 'each optional suite runs once')
    const failed = prove('test:deploy-verify')
    assert.deepEqual(failed.statuses, [0, 1], failed.output)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function rawArtifactPattern() {
  const download = appWorkflow.jobs.merge.steps?.find((step) =>
    step.uses?.startsWith('actions/download-artifact@'),
  )
  assert.ok(download?.with?.pattern)
  const pattern = download.with.pattern
    .replace(`\${{ github.run_id }}`, '123')
    .replace(`\${{ github.run_attempt }}`, '1')
    .replace(`\${{ steps.target.outputs.safe }}`, 'apps__example-api')
  const matches = (name: string) =>
    spawnSync('bash', ['-c', '[[ "$1" == $2 ]]', 'glob', name, pattern], {
      env: invocationEnv(),
    }).status === 0
  for (const count of [2, 4, 5, 6, 7, 8])
    for (let index = 1; index <= count; index++)
      assert.equal(matches(`coverage-raw-123-1-apps__example-api-${index}-of-${count}`), true)
  assert.equal(matches('coverage-raw-123-1-apps__example-api-v2-1-of-8'), false)
  assert.equal(matches('coverage-raw-123-1-apps__example-api-8-of-8-extra'), false)
  assert.equal(matches('coverage-raw-123-2-apps__example-api-8-of-8'), false)
  assert.equal(matches('coverage-raw-123-1-apps__example-api-1-of-1'), false)
  assert.equal(matches('coverage-raw-123-1-apps__example-api-9-of-9'), false)
  assert.equal(matches('coverage-raw-123-1-apps__example-api-1-of-9'), false)

  const run = appWorkflow.jobs.part.steps?.find((step) => step.id === 'part')?.run
  assert.ok(run)
  // Stop at the CLI boundary; the Product fixture runs the same command with real Vitest.
  const script = `bun() { exit 0; }\n${run}`
  for (const [count, index, accepted] of [
    [2, 2, true],
    [4, 4, true],
    [5, 5, true],
    [6, 6, true],
    [7, 7, true],
    [8, 8, true],
    [1, 1, false],
    [9, 9, false],
    [9, 1, false],
    [7, 8, false],
    [8, 0, false],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync('bash', ['-c', script], {
      env: {
        ...invocationEnv(),
        WORKSPACE: 'apps/fixture-api',
        COUNT: String(count),
        INDEX: String(index),
        PROOF: 'false',
        GITHUB_OUTPUT: '/dev/null',
        RUNNER_TEMP: '/unused',
      },
      encoding: 'utf8',
    })
    if (result.error) throw result.error
    assert.equal(result.status, accepted ? 0 : 1, `${index}/${count}: ${result.stderr}`)
  }
}

// go-silex/unkillable-kit#958: `ci` names every job past the target and never changes its verdict.
function slowJobWarnings() {
  const step = jobs.ci.steps?.at(-1)
  assert.equal(step?.name, 'Warn on jobs past five minutes', 'it measures `ci` after its joins')
  assert.equal(step.if, 'always()', 'a failed join must not hide the slow jobs')
  const { run = '', env = {} } = step
  const sha = (event: Value) =>
    evaluate(env.HEAD_SHA, { github: { event, sha: 'merge-sha' } }, true)
  assert.equal(sha({ pull_request: { head: { sha: 'head-sha' } } }), 'head-sha')
  assert.equal(sha({}), 'merge-sha')

  const now = Math.floor(Date.now() / 1000)
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z')
  const job = (name: string, seconds: number, runId = '88') => ({
    name,
    details_url: `https://github.com/kit/fixture/actions/runs/${runId}/job/1`,
    started_at: iso(now - 1000) as string | null,
    completed_at: iso(now - 1000 + seconds),
  })
  const runningCi = (seconds: number) => ({
    ...job('ci', 0),
    started_at: iso(now - seconds),
    completed_at: null,
  })
  const bin = mkdtempSync(join(tmpdir(), 'ci-slow-jobs-'))
  try {
    const checkRuns = join(bin, 'check-runs.json')
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/sh
[ "$*" = 'api --paginate --slurp repos/kit/fixture/commits/head-sha/check-runs?per_page=100' ] || exit 64
[ -s '${checkRuns}' ] && cat '${checkRuns}'
`,
      { mode: 0o755 },
    )
    const report = (...pages: object[][]) => {
      const body = pages.map((check_runs) => ({ check_runs }))
      writeFileSync(checkRuns, pages.length ? JSON.stringify(body) : '')
      const result = spawnSync('bash', ['-e', '-c', run], {
        env: {
          ...invocationEnv(),
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_REPOSITORY: 'kit/fixture',
          GITHUB_RUN_ID: '88',
          HEAD_SHA: 'head-sha',
        },
        encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout.split('\n').filter(Boolean)
    }
    assert.deepEqual(
      report(
        [
          { ...job('never started', 0), started_at: null },
          job('Root core', 317),
          job('Root coverage coverage-1', 300),
          job('Tooling tooling-1', 0),
          job('Product CI job', 900, '887'),
          { ...job('external', 900), details_url: null },
        ],
        [job('Root coverage partition apps__a / Coverage part 2', 301), runningCi(10)],
      ).map((line) => line.split('. ')[0]),
      [
        '::warning title=CI job past five minutes::Root core ran 317 s',
        '::warning title=CI job past five minutes::Root coverage partition apps__a / Coverage part 2 ran 301 s',
      ],
    )
    assert.match(report([runningCi(400)]).join('\n'), /^::warning [^\n]*::ci ran 4\d\d s\.[^\n]*$/)
    // A failed call, an empty answer and an answer without this run all say so.
    for (const pages of [[], [[]], [[job('Product CI job', 900, '887')]]])
      assert.match(
        report(...pages).join('\n'),
        /^::notice title=CI job durations unavailable::[^\n]*$/,
      )
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
}

// go-silex/unkillable-kit#1007: one warning for a completed `CI` attempt, outside the merge decision.
function runDurationWarning() {
  const { jobs: mergeJobs } = Bun.YAML.parse(
    readFileSync(join(root, '.github/workflows/merge-on-green.yml'), 'utf8'),
  ) as { jobs: Record<string, Job & { name?: string; permissions?: object }> }
  const job = mergeJobs['ci-duration']
  // The gate ignores this one check name. Under any other, a pending report could hold a merge.
  assert.equal(job.name, 'merge-on-green')
  assert.deepEqual(dependencies(job), [], 'a skipped or failed gate job must not hide the report')
  assert.deepEqual(job.permissions, {})
  assert.equal(job['continue-on-error'], true)
  assert.equal(job.steps?.length, 1)
  const run = job.steps?.[0]?.run ?? ''

  const wakes = (name: string, conclusion: string, event_name = 'workflow_run', attempt = '1') =>
    evaluate(
      job.if ?? '',
      {
        github: { event_name, run_attempt: attempt, event: { workflow_run: { name, conclusion } } },
      },
      true,
    )
  for (const conclusion of ['success', 'failure', 'cancelled', 'timed_out'])
    assert.equal(wakes('CI', conclusion), 'true', conclusion)
  assert.equal(wakes('CI', 'skipped'), 'false', 'a draft PR runs nothing')
  assert.equal(wakes('Product CI', 'success'), 'false')
  assert.equal(wakes('CI', 'success', 'push'), 'false')
  assert.equal(
    wakes('CI', 'success', 'workflow_run', '2'),
    'false',
    'a replay warns no second time',
  )

  const start = Date.parse('2026-12-23T09:43:55Z')
  const iso = (seconds: number) =>
    new Date(start + seconds * 1000).toISOString().replace('.000Z', 'Z')
  const report = (seconds: number, fields: Record<string, unknown> = {}) => {
    const workflow_run = {
      html_url: 'https://github.com/kit/fixture/actions/runs/88',
      run_attempt: 1,
      conclusion: 'success',
      created_at: iso(0),
      run_started_at: iso(0),
      updated_at: iso(seconds),
      ...fields,
    }
    const result = spawnSync('bash', ['-e', '-c', run], {
      env: { ...invocationEnv(), GITHUB_EVENT_PATH: '/dev/stdin' },
      input: JSON.stringify({ workflow_run }),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const lines = result.stdout.trimEnd().split('\n')
    assert.equal(lines.length, 1, 'one line per attempt')
    return lines[0]
  }
  const warning = '::warning title=CI run past five minutes::'
  const url = 'https://github.com/kit/fixture/actions/runs/88/attempts'

  // The end of a run is the end of its last job, cleanup included. Skipped jobs take no time.
  type Span = [start: number, end: number]
  const spans: Array<[string, number, Span[]]> = [
    ['one job at the target', 300, [[5, 300]]],
    ['queueing alone crosses it', 301, [[99, 301]]],
    [
      'sequential short jobs',
      341,
      [
        [99, 160],
        [160, 330],
        [330, 341],
      ],
    ],
    [
      'overlapping jobs, 560 s added up',
      290,
      [
        [10, 290],
        [10, 290],
      ],
    ],
    [
      'late cleanup after `ci` read 299 s',
      301,
      [
        [10, 280],
        [280, 301],
      ],
    ],
    [
      'skipped jobs',
      300,
      [
        [10, 300],
        [300, 300],
      ],
    ],
  ]
  for (const [name, seconds, jobs] of spans) {
    const line = report(Math.max(...jobs.map(([, end]) => end)))
    assert.equal(line.startsWith(warning), seconds > 300, name)
    assert.ok(line.includes(`${url}/1 took ${seconds} s from start to cleanup`), name)
  }

  // A rerun starts its own clock; `created_at` stays that of the first attempt.
  const rerun = { run_attempt: 3, run_started_at: iso(1637) }
  assert.equal(
    report(1811, rerun),
    `${url}/3 took 174 s from start to cleanup, conclusion success. A rerun can reuse earlier jobs: it does not prove the 300 s target.`,
  )
  assert.ok(report(1938, rerun).startsWith(`${warning}${url}/3 took 301 s`))

  // Another run on the same commit reports its own times under its own link.
  const twin = { html_url: 'https://github.com/kit/fixture/actions/runs/89' }
  assert.ok(report(301, twin).startsWith(`${warning}${twin.html_url}/attempts/1 took 301 s`))

  assert.match(report(300), /Within the 300 s target\.$/)
  // Cancelled and failed runs never read as within the target, and still warn past it.
  for (const conclusion of ['cancelled', 'failure', 'timed_out']) {
    assert.match(report(120, { conclusion }), /Not a successful run/)
    assert.ok(report(301, { conclusion }).startsWith(warning))
  }
  for (const missing of [
    { run_started_at: null },
    { updated_at: null },
    { conclusion: null },
    { run_attempt: null },
    { run_started_at: iso(400) },
  ])
    assert.match(report(120, missing), /^::notice title=CI run duration unavailable::/)
}

function coverageReceiptStaging() {
  const steps = jobs.ci.steps
  const download = steps?.find((step) => step.name === 'Download shard receipts')
  const staging = steps?.find((step) => step.name === 'Stage shard receipts')
  assert.ok(staging?.run && staging.env?.SHARD_PATTERN)
  assert.ok(download?.with?.pattern)
  const stageRun = staging.run
  const stagePattern = staging.env.SHARD_PATTERN
  const downloadPattern = download.with.pattern
  function pattern(tooling: string, outerProof: string, role = 'kit', result: Result = 'success') {
    const scope = context('push', { 'coverage-plan': 'success', tooling: result }, tooling, {
      outerProof,
      outerProofRole: role,
    })
    scope.github = { event_name: 'push', run_id: '123', run_attempt: '1' }
    const expand = (input: string) =>
      input.replace(/\$\{\{.*?\}\}/gs, (expr) => evaluate(expr, scope, false))
    const value = expand(downloadPattern)
    assert.equal(expand(stagePattern), value)
    return value
  }
  const coverageOnly = pattern('false', 'false')
  const full = pattern('true', 'true')
  for (const [glob, tooling, proof] of [
    [coverageOnly, false, false],
    [full, true, true],
    [pattern('true', 'core'), true, false],
    [pattern('false', 'true'), false, true],
    [pattern('true', 'false', 'product', 'skipped'), false, false],
    [pattern('true', 'true', 'kit', 'failure'), true, false],
  ] as const) {
    const mandatory = [
      'root-core-123-1',
      'root-coverage-123-1-coverage-1',
      'root-coverage-123-1-merge-apps__example-api',
    ]
    const tool = 'tooling-123-1-1'
    const outer = 'outer-proof-123-1-core'
    const result = spawnSync(
      'bash',
      [
        '-c',
        'glob=$1; shift; for name; do if [[ "$name" == $glob ]]; then echo "$name"; fi; done',
        'glob',
        glob,
        ...mandatory,
        tool,
        outer,
        'root-core-123-1-extra',
        'root-core-123-2',
        'root-coverage-123-2-coverage-1',
        'tooling-1234-1-1',
        'coverage-raw-123-1-apps__example-api-1-of-4',
        'coverage-123-1-coverage-1',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(result.status, 0, result.stderr)
    const expected = [...mandatory, ...(tooling ? [tool] : []), ...(proof ? [outer] : [])]
    assert.deepEqual(result.stdout.trim().split('\n'), expected, glob)
  }
  function stage(fixture: string, path?: string, bash = 'bash', glob = coverageOnly) {
    return spawnSync(bash, ['-euc', stageRun], {
      env: {
        ...invocationEnv(),
        RUNNER_TEMP: fixture,
        SHARD_PATTERN: glob,
        GITHUB_RUN_ID: '123',
        GITHUB_RUN_ATTEMPT: '1',
        ...(path !== undefined && { PATH: path }),
      },
      encoding: 'utf8',
    })
  }
  assert.notEqual(String(download.with['merge-multiple']), 'true')
  assert.equal(
    evaluate(
      download.if ?? 'success()',
      context('pull_request', { coverage: 'skipped', 'coverage-partitions': 'skipped' }),
      false,
    ),
    'true',
  )

  const ordinary = 'root-coverage-packages__example.json'
  const partitioned = 'root-coverage-apps__example-api.json'
  const group = 'root-coverage-123-1-coverage-1'
  const merge = 'root-coverage-123-1-merge-apps__example-api'
  function core(fixture: string, single = false) {
    const target = join(fixture, 'root-receipts')
    const copy = join(fixture, 'shard-receipts', single ? '' : 'root-core-123-1')
    for (const dir of [target, copy]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'root-core.json'), 'core')
    }
    return target
  }
  const mixed = mkdtempSync(join(tmpdir(), 'ci-mixed-receipts-'))
  try {
    const families = [
      ['tooling-123-1-1/tooling-1.json', 'tooling-receipts'],
      ['outer-proof-123-1-core/root-receipts/root-core.json', 'outer-proof-downloads'],
    ] as const
    for (const [file] of families) {
      const receipt = join(mixed, 'shard-receipts', file)
      mkdirSync(resolve(receipt, '..'), { recursive: true })
      writeFileSync(receipt, file)
    }
    // Even selected names inside one flattened archive cannot stand in for missing shards.
    const target = join(mixed, 'root-receipts')
    mkdirSync(target)
    writeFileSync(join(target, 'root-core.json'), 'core')
    assert.equal(stage(mixed, undefined, 'bash', full).status, 1)
    assert.equal(existsSync(join(mixed, 'tooling-receipts')), false)
    core(mixed)
    writeFileSync(join(target, 'root-core.json'), 'other')
    assert.equal(stage(mixed, undefined, 'bash', full).status, 1)
    writeFileSync(join(target, 'root-core.json'), 'core')
    assert.equal(stage(mixed).status, 1)
    const result = stage(mixed, undefined, 'bash', full)
    assert.equal(result.status, 0, result.stderr)
    for (const [file, dest] of families) {
      assert.equal(readFileSync(join(mixed, dest, file), 'utf8'), file)
    }
    assert.deepEqual(readdirSync(target), ['root-core.json'])
  } finally {
    rmSync(mixed, { recursive: true, force: true })
  }
  for (const [inputs, expected] of [
    [[], []],
    [[`${group}/${ordinary}`], [ordinary]],
    [
      [`${group}/${ordinary}`, `${merge}/${partitioned}`],
      [ordinary, partitioned],
    ],
    [[`${group}/${ordinary}`, `${merge}/${ordinary}`], null],
    [[`${group}/nested/${ordinary}`, `${merge}/${partitioned}`], null],
  ] as const) {
    function assertLayout() {
      const fixture = mkdtempSync(join(tmpdir(), 'ci-receipt-staging-'))
      try {
        const target = core(fixture, inputs.length === 0)
        for (const file of inputs) {
          const receipt = join(fixture, 'shard-receipts', file)
          mkdirSync(resolve(receipt, '..'), { recursive: true })
          writeFileSync(receipt, file)
        }
        const staged = stage(fixture)
        if (staged.error) throw staged.error
        function assertLayoutResult() {
          if (expected === null) {
            assert.equal(
              staged.stderr,
              inputs[1]?.endsWith(ordinary)
                ? 'Duplicate coverage receipt\n'
                : 'Unexpected coverage receipt\n',
            )
            assert.equal(staged.status, 1, inputs.join(', '))
          } else {
            assert.equal(staged.status, 0, staged.stderr)
            assert.deepEqual(readdirSync(target).sort(), ['root-core.json', ...expected].sort())
            for (const file of expected) {
              const source: string | undefined = inputs.find((candidate) =>
                candidate.endsWith(file),
              )
              assert.equal(readFileSync(join(target, file), 'utf8'), source)
            }
          }
        }
        assertLayoutResult()
      } finally {
        rmSync(fixture, { recursive: true, force: true })
      }
    }
    assertLayout()
  }
  function assertStagingFailures() {
    for (const [program, status, message] of [
      ['mkdir', 127, 'Cannot create shard receipt directory\n'],
      ['mv', 43, 'Cannot stage shard artifact\n'],
      ['ln', 37, 'Cannot link coverage receipt\n'],
    ] as const) {
      const fixture = mkdtempSync(join(tmpdir(), 'ci-stage-failure-'))
      try {
        const bin = join(fixture, 'bin')
        core(fixture)
        const source = join(fixture, 'shard-receipts', program === 'ln' ? group : 'tooling-123-1-1')
        mkdirSync(bin)
        mkdirSync(source)
        writeFileSync(join(source, ordinary), 'receipt')
        writeFileSync(
          join(bin, program),
          `#!/bin/sh\nprintf '%s\\n' '##[untrusted' >&2\nexit ${status}\n`,
          {
            mode: 0o755,
          },
        )
        const result = stage(fixture, `${bin}:${process.env.PATH}`, 'bash', full)
        assert.equal(result.status, status)
        assert.equal(result.stderr, message)
        assert.equal(existsSync(join(fixture, 'root-receipts', ordinary)), false)
      } finally {
        rmSync(fixture, { recursive: true, force: true })
      }
    }
  }
  assertStagingFailures()
  function assertMissingLinkWithDuplicate() {
    const fixture = mkdtempSync(join(tmpdir(), 'ci-stage-no-ln-'))
    try {
      const bin = join(fixture, 'bin')
      const source = join(fixture, 'shard-receipts', group)
      const target = core(fixture)
      mkdirSync(bin)
      mkdirSync(source)
      const cmp = Bun.which('cmp')
      assert.ok(cmp)
      const bash = Bun.which('bash')
      assert.ok(bash)
      symlinkSync(cmp, join(bin, 'cmp'))
      writeFileSync(join(source, ordinary), 'new receipt')
      writeFileSync(join(target, ordinary), 'original receipt')
      const duplicate = stage(fixture, undefined, bash)
      assert.equal(duplicate.status, 1)
      assert.equal(duplicate.stderr, 'Duplicate coverage receipt\n')
      assert.equal(readFileSync(join(target, ordinary), 'utf8'), 'original receipt')
      const result = stage(fixture, bin, bash)
      assert.equal(result.status, 127)
      assert.equal(result.stderr, 'Cannot link coverage receipt\n')
      assert.equal(readFileSync(join(target, ordinary), 'utf8'), 'original receipt')
      writeFileSync(join(bin, 'ln'), '#!/bin/sh\nexit 0\n', { mode: 0o644 })
      const inaccessible = stage(fixture, bin, bash)
      assert.equal(inaccessible.status, 126)
      assert.equal(inaccessible.stderr, 'Cannot link coverage receipt\n')
      assert.equal(readFileSync(join(target, ordinary), 'utf8'), 'original receipt')
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }
  assertMissingLinkWithDuplicate()
  const fixture = mkdtempSync(join(tmpdir(), 'ci-receipt-inert-'))
  try {
    const target = core(fixture)
    const source = join(fixture, 'shard-receipts', group)
    mkdirSync(source)
    writeFileSync(join(source, '::sample%##[text\r\nnext'), '')
    const result = stage(fixture)
    assert.equal(result.status, 1)
    assert.equal(result.stderr, 'Unexpected coverage receipt\n')
    assert.deepEqual(readdirSync(target), ['root-core.json'])
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function appIsolation() {
  const caller = jobs['coverage-partitions']
  assert.deepEqual(dependencies(caller), ['coverage-plan'])
  assert.equal(appWorkflow.jobs.part.if, undefined)
  assert.equal(appWorkflow.jobs.merge.if, undefined)
  const uploads = appWorkflow.jobs.merge.steps?.filter((step) =>
    step.uses?.startsWith('actions/upload-artifact@'),
  )
  assert.equal(uploads?.length, 2)
  for (const upload of uploads ?? []) {
    assert.ok(upload.with?.name?.includes(`\${{ steps.target.outputs.safe }}`))
    assert.ok(!upload.with?.name?.includes('job-index'))
  }
  assert.equal(enabled(appWorkflow.jobs.merge, 'push', { part: 'success', other: 'failure' }), true)
  assert.equal(
    enabled(appWorkflow.jobs.merge, 'push', { part: 'failure', other: 'success' }),
    false,
  )
  assert.equal(caller.with?.proof, undefined, 'ordinary partitions use the proof default')
  // coverageReceiptStaging() downloads this name into the Root join.
  assert.equal(
    coverageReceiptName(
      appWorkflow.jobs.merge,
      'apps/example-api',
      appWorkflow.on.workflow_call.inputs.proof.default,
    ),
    'root-coverage-123-1-merge-apps__example-api',
  )
}

function gitSentinelPreflight() {
  const sentinel = mkdtempSync(join(tmpdir(), 'ci-preflight-sentinel-'))
  const git = fixtureGit(sentinel, fixtureEnv(sentinel))
  const trace = join(sentinel, 'git-trace')
  const poisoned = {
    GIT_DIR: join(sentinel, '.git'),
    GIT_WORK_TREE: sentinel,
    GIT_INDEX_FILE: join(sentinel, '.git/index'),
    GIT_OBJECT_DIRECTORY: join(sentinel, '.git/objects'),
    GIT_TRACE: trace,
  }
  const original = Object.fromEntries(Object.keys(poisoned).map((key) => [key, process.env[key]]))
  try {
    git('init', '-q')
    writeFileSync(join(sentinel, 'canary'), 'sentinel\n')
    git('add', 'canary')
    git('-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'commit', '-qm', 'sentinel')
    const sentinelOid = git('rev-parse', 'HEAD')
    const canaries = ['.git/config', '.git/index', 'canary'].map((path) => join(sentinel, path))
    const before = canaries.map((path) => readFileSync(path))
    Object.assign(process.env, poisoned)

    failedPreflight()
    protectedDriftPreflight()
    successfulPreflight()

    // Launch the harness as a hook would; do not sanitize the test's input.
    const result = spawnSync(
      process.execPath,
      [
        '--no-install',
        '--no-env-file',
        `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
        join(import.meta.dirname, 'test-inheritance-preflight.ts'),
      ],
      { cwd: root, env: { ...invocationEnv(), ...poisoned }, encoding: 'utf8' },
    )
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stdout + result.stderr)
    // Empty SHA-1 tree, fixed author/committer and timestamp, subject "inheritance fixture".
    assert.match(
      result.stdout,
      /^inheritance upstreamCommit=190e7a5beab6d2c738de2ddceaa69bb2d19d4466$/m,
    )
    assert.equal(existsSync(trace), false, 'fixture Git inherited the sentinel trace path')
    assert.equal(git('rev-parse', 'HEAD'), sentinelOid, 'fixture changed the sentinel HEAD')
    assert.deepEqual(
      canaries.map((path) => readFileSync(path)),
      before,
      'fixture changed the sentinel',
    )
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(sentinel, { recursive: true, force: true })
  }
}

proofSelectionGuard()
portedLauncherInventory()
hookLauncherInventory()
coverageReceiptStaging()
coverageParticipation()
gitSentinelPreflight()
kitJobBudget()
if (outerProofShards) outerProofParticipation(outerProofShards)
appIsolation()
rawArtifactPattern()
slowJobWarnings()
runDurationWarning()
console.log('CI preflight workflow fixtures passed')
