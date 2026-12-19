import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { linkModules } from './lib/fixture-modules'
import { readKitRoster } from './lib/kit-apps'
import { declareOmission } from './lib/omission-fixture'
import { attachSignalForwarding, killProcessTree } from './lib/self-test'
import { productCompatToolingTasks, toolingShardCount } from './lib/tooling-shards.ts'
import { resolveTreeIdentity } from './resolve-tree-identity.ts'
import { weightsFromBlobs } from './root-gate-coverage-measure.ts'
import { DEFAULT_WEIGHT, weightedParts } from './root-gate-coverage-weights.ts'
import { joinShards } from './root-gate-join'
import { partMarginWarning } from './root-gate-part-margin'
import { stageParts } from './root-gate-parts'
import { gateEnv, gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'
import {
  joinTooling,
  localTogether,
  together,
  toolingSeconds,
  toolingShardTasks,
  wideTasks,
} from './root-gate-tooling'

const kitScripts = import.meta.dirname

function command(cwd: string, env: NodeJS.ProcessEnv, executable: string, args: string[]) {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function requireSuccess(result: SpawnSyncReturns<string>) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
}

function joinArgs(dir: string, producers = 'success', coverage = 'success', parts = 'success') {
  return [
    '--ci-join',
    dir,
    '--producers-result',
    producers,
    '--coverage-result',
    coverage,
    '--parts-result',
    parts,
  ]
}

function assertTimings(
  output: string,
  expected: { task: string; status: 'passed' | 'failed'; exitCode: number }[],
) {
  const records = output
    .split('\n')
    .filter((line) => line.startsWith('{"event":"root-gate:task"'))
    .map((line) => JSON.parse(line))
  assert.equal(records.length, expected.length)
  for (const [index, record] of records.entries()) {
    assert.deepEqual(
      { task: record.task, status: record.status, exitCode: record.exitCode },
      expected[index],
    )
    assert.equal(typeof record.durationMs, 'number')
    assert.ok(Number.isFinite(record.durationMs) && record.durationMs >= 0)
  }
}

/** Each task's output is one block, in the order given: its header, its output, its record. */
function assertBlocks(output: string, tasks: string[]) {
  const blocks = output.split('root-gate: running ').slice(1)
  assert.equal(blocks.length, tasks.length, output)
  for (const [index, block] of blocks.entries()) {
    const task = tasks[index]
    assert.ok(block.startsWith(`${task}\n`), block)
    assert.deepEqual(block.match(/progress:[a-z0-9:]+/g), [`progress:${task}`], block)
    assert.ok(block.trimEnd().split('\n').at(-1)?.includes(`"task":"${task}"`), block)
  }
}

/** Largest number of tasks open together, from the start and `end:` lines of the effects log. */
function mostAtOnce(effects: string) {
  let open = 0
  let most = 0
  for (const line of effects.trimEnd().split('\n')) {
    open += line.startsWith('end:') ? -1 : 1
    most = Math.max(most, open)
  }
  return most
}

// A fixture task records its start, then obeys the ROOT_FIXTURE_* variables of the test:
// NOISE prints that many bytes, AWAIT holds a task until a file contains every text given
// ({"<task>": ["<file>", "<text>", …]}, exit 98 after 30 s), HOLD keeps every task open that
// many milliseconds and records its end.
const fixtureTask = `import { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
const task = process.argv[2]
appendFileSync('effects.txt', task + '\\n')
if (process.env.ROOT_FIXTURE_CAPTURE) writeFileSync('env-' + task, JSON.stringify({
  optionalLocks: process.env.GIT_OPTIONAL_LOCKS,
  transpilerCache: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
}))
if (process.env.ROOT_FIXTURE_PROGRESS) writeSync(1, 'progress:' + task)
if (process.env.ROOT_FIXTURE_NOISE) writeSync(1, 'x'.repeat(Number(process.env.ROOT_FIXTURE_NOISE)))
const [file, ...texts] = JSON.parse(process.env.ROOT_FIXTURE_AWAIT ?? '{}')[task] ?? []
const deadline = Date.now() + 30000
const written = () => {
  const content = existsSync(file) ? readFileSync(file, 'utf8') : ''
  return texts.every((text) => content.includes(text))
}
while (file && !written()) {
  if (Date.now() > deadline) process.exit(98)
  Bun.sleepSync(5)
}
if (process.env.ROOT_FIXTURE_HOLD) {
  Bun.sleepSync(Number(process.env.ROOT_FIXTURE_HOLD))
  appendFileSync('effects.txt', 'end:' + task + '\\n')
}
if (process.env.ROOT_FIXTURE_FAIL === task) process.exit(17)
`

const DEFAULT_COVERAGE_SCRIPT = 'bun run task.ts test:coverage'

type FixtureTemplate = { dir: string; sha: string; owned: boolean }
const fixtureTemplates = new Map<string, FixtureTemplate>()
let partitionSeedTemplate: FixtureTemplate | undefined
let templateParentDir: string | undefined

function baseFixtureEnv(fixture: string): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('GIT_') ||
      key.startsWith('GITHUB_') ||
      key.startsWith('ROOT_FIXTURE_') ||
      key === 'COVERAGE_LIST_ONLY' ||
      key === 'COVERAGE_LIST_KIT' ||
      key === 'COVERAGE_ONLY' ||
      key === 'COVERAGE_CHANGED_BASE' ||
      key === 'BUN_OPTIONS' ||
      key === 'BUN_RUNTIME_TRANSPILER_CACHE_PATH' ||
      key === 'ROOT_GATE_INVOKER_BUN_OPTIONS'
    )
      delete env[key]
  }
  env.GIT_CONFIG_GLOBAL = join(fixture, 'gitconfig')
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GITHUB_ACTIONS = 'true'
  env.GITHUB_REPOSITORY = 'kit/root-gate-fixture'
  env.GITHUB_RUN_ID = '12345'
  env.GITHUB_RUN_ATTEMPT = '1'
  return env
}

function createFixtureTemplate(coverageScript: string): FixtureTemplate {
  const cached = fixtureTemplates.get(coverageScript)
  if (cached) return cached
  const dir = mkdtempSync(join(templateParentDir ?? tmpdir(), 'kit-root-gate-tpl-'))
  try {
    return populateFixtureTemplate(dir, coverageScript)
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function populateFixtureTemplate(dir: string, coverageScript: string): FixtureTemplate {
  const env = baseFixtureEnv(dir)
  writeFileSync(env.GIT_CONFIG_GLOBAL!, '[maintenance]\n auto = false\n[gc]\n auto = 0\n')

  const defaultTemplate = fixtureTemplates.get(DEFAULT_COVERAGE_SCRIPT)
  if (defaultTemplate && coverageScript !== DEFAULT_COVERAGE_SCRIPT) {
    cpSync(defaultTemplate.dir, dir, { recursive: true, verbatimSymlinks: true })
    const pkgPath = join(dir, 'package.json')
    const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
    manifest.scripts['test:coverage'] = coverageScript
    writeFileSync(pkgPath, JSON.stringify(manifest))
    const git = (...args: string[]) => command(dir, env, 'git', args)
    requireSuccess(git('commit', '-qa', '--amend', '-m', 'fixture'))
    const sha = git('rev-parse', 'HEAD')
    requireSuccess(sha)
    const entry = { dir, sha: sha.stdout.trim(), owned: true }
    fixtureTemplates.set(coverageScript, entry)
    return entry
  }

  const fixtureScripts = join(dir, 'scripts/kit')
  mkdirSync(fixtureScripts, { recursive: true })
  for (const name of readdirSync(kitScripts)) {
    if (
      (name === 'root-gate.ts' || /^root-gate-.*\.ts$/.test(name)) &&
      !name.endsWith('.test.ts')
    ) {
      copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
    }
  }
  mkdirSync(join(fixtureScripts, 'lib'))
  for (const name of [
    'lib/jsonc-strict.ts',
    'lib/kit-apps.ts',
    'lib/root-gate-receipt.ts',
    'lib/tooling-shards.ts',
    'lib/workflow-log.ts',
    'lib/checkout-ls-files.ts',
    'lib/checkout-integrity.ts',
    'resolve-tree-identity.ts',
    'check-lock-provenance.ts',
    'check-release-age-excludes.ts',
  ])
    copyFileSync(join(kitScripts, name), join(fixtureScripts, name))
  cpSync(join(kitScripts, 'lock-provenance'), join(fixtureScripts, 'lock-provenance'), {
    recursive: true,
  })
  mkdirSync(join(dir, 'config/kit'), { recursive: true })
  for (const config of [
    'config/kit/zero-edit-zones.json',
    'config/kit/bunfig.gates.toml',
    'config/kit/lock-policy.json',
  ])
    copyFileSync(join(kitScripts, '../..', config), join(dir, config))
  mkdirSync(join(dir, 'config/product'), { recursive: true })
  writeFileSync(
    join(dir, 'config/product/inheritance.json'),
    JSON.stringify({ upstreamCommit: 'a'.repeat(40) }),
  )
  for (const app of readKitRoster(dir).apps) {
    mkdirSync(join(dir, 'apps', app), { recursive: true })
    writeFileSync(join(dir, 'apps', app, 'package.json'), '{}\n')
  }
  writeFileSync(join(fixtureScripts, 'test-coverage.ts'), 'process.exit(0)\n')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      private: true,
      trustedDependencies: [],
      scripts: {
        'validate:full': `${rootGateLaunch} core:first test:coverage core:last core:tail`,
        'validate:tooling': `${rootGateLaunch} tooling:first tooling:last tooling:tail tooling:zz`,
        'tooling:first': 'bun run task.ts tooling:first',
        'tooling:last': 'bun run task.ts tooling:last',
        'tooling:tail': 'bun run task.ts tooling:tail',
        'tooling:zz': 'bun run task.ts tooling:zz',
        'core:first': 'bun run task.ts core:first',
        'test:coverage': coverageScript,
        'core:last': 'bun run task.ts core:last',
        'core:tail': 'bun run task.ts core:tail',
      },
    }),
  )
  writeFileSync(
    join(dir, 'bun.lock'),
    JSON.stringify({ lockfileVersion: 1, workspaces: { '': {} }, packages: {} }),
  )
  writeFileSync(join(dir, 'task.ts'), fixtureTask)

  const git = (...args: string[]) => command(dir, env, 'git', args)
  requireSuccess(git('init', '-q'))
  requireSuccess(git('config', 'user.name', 'Root Gate Fixture'))
  requireSuccess(git('config', 'user.email', 'root-gate@example.invalid'))
  requireSuccess(git('add', '--all'))
  requireSuccess(git('commit', '-q', '-m', 'fixture'))
  const sha = git('rev-parse', 'HEAD')
  requireSuccess(sha)
  const entry = { dir, sha: sha.stdout.trim(), owned: true }
  fixtureTemplates.set(coverageScript, entry)
  return entry
}

function cleanupTemplates() {
  for (const entry of fixtureTemplates.values()) {
    if (entry.owned) rmSync(entry.dir, { recursive: true, force: true })
  }
  fixtureTemplates.clear()
  if (partitionSeedTemplate?.owned) {
    rmSync(partitionSeedTemplate.dir, { recursive: true, force: true })
  }
  partitionSeedTemplate = undefined
}

function withFixture(
  coverageScript: string,
  exercise: (fixture: string, env: NodeJS.ProcessEnv) => void,
) {
  const template = createFixtureTemplate(coverageScript)
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-'))
  try {
    cpSync(template.dir, fixture, { recursive: true, verbatimSymlinks: true })
    const env = baseFixtureEnv(fixture)
    env.GITHUB_SHA = template.sha
    exercise(fixture, env)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function declareFixturePartition(fixture: string) {
  writeFileSync(
    join(fixture, 'scripts/kit/test-coverage.ts'),
    `console.log(process.env.COVERAGE_LIST_PARTS === '1' ? 'apps/example-api 2' : 'apps/example-api')\n`,
  )
}

function convertFixtureCoverage(dir: string) {
  const original = join(dir, 'root-coverage.json')
  const coverage = JSON.parse(readFileSync(original, 'utf8'))
  coverage.shard = 'apps/example-api'
  coverage.partition = { count: 2, blobs: ['a'.repeat(64), 'b'.repeat(64)] }
  writeFileSync(join(dir, 'root-coverage-apps__example-api.json'), JSON.stringify(coverage))
  rmSync(original)
}

function writeFixtureShard(
  dir: string,
  workspace: string,
  coverage: Record<string, unknown>,
  partitions: ReadonlyMap<string, number>,
) {
  const count = partitions.get(workspace)
  const receipt = {
    ...coverage,
    shard: workspace,
    ...(count === undefined
      ? {}
      : {
          partition: { count, blobs: Array.from({ length: count }, (_, i) => `${i}`.repeat(64)) },
        }),
  }
  writeFileSync(
    join(dir, `root-coverage-${workspace.replace('/', '__')}.json`),
    `${JSON.stringify(receipt)}\n`,
  )
}

function sameRunJoin() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    declareFixturePartition(fixture)
    const receipts = join(fixture, 'receipts')
    mkdirSync(receipts)
    const root = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    requireSuccess(root('--ci-group', 'core', '--receipt', join(receipts, 'root-core.json')))
    assert.equal(
      readFileSync(join(fixture, 'effects.txt'), 'utf8'),
      'core:first\ncore:last\ncore:tail\n',
    )
    requireSuccess(
      root('--ci-group', 'coverage', '--receipt', join(receipts, 'root-coverage.json')),
    )
    assert.equal(
      readFileSync(join(fixture, 'effects.txt'), 'utf8'),
      'core:first\ncore:last\ncore:tail\ntest:coverage\n',
    )

    convertFixtureCoverage(receipts)
    requireSuccess(root(...joinArgs(receipts)))
    rmSync(join(receipts, 'root-coverage-apps__example-api.json'))
    const missingCoverage = root(...joinArgs(receipts))
    assert.ok(
      missingCoverage.status !== null && missingCoverage.status !== 0,
      'missing Coverage must fail',
    )
  })
}

function inertJoinDiagnostics() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const root = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const hostile = '::sample%##[text\r\nnext'
    const receipts = join(fixture, hostile)
    declareFixturePartition(fixture)
    // A receipts path that is no directory keeps its cause, path included.
    writeFileSync(receipts, '')
    const unreadable = root(...joinArgs(receipts))
    assert.equal(unreadable.status, 1)
    assert.match(unreadable.stderr, /ENOTDIR/)
    assert.ok(unreadable.stderr.includes(':\\:sample%#\\#[text\\r\\nnext'))
    assert.equal(
      unreadable.stderr.split('\n').filter((line) => line.startsWith('root-gate:')).length,
      1,
    )
    // A download that matched nothing leaves no directory: an empty inventory.
    rmSync(receipts)
    const missing = root(...joinArgs(receipts))
    assert.equal(missing.status, 1)
    assert.match(
      missing.stderr,
      /^root-gate: expected Core plus one receipt per selected coverage workspace$/m,
    )
    assert.equal(existsSync(receipts), false)
    const malformedReceipts = join(fixture, 'malformed-receipts')
    mkdirSync(malformedReceipts)
    writeFileSync(join(malformedReceipts, 'root-core.json'), `{"text":${JSON.stringify(hostile)},}`)
    const malformed = root(...joinArgs(malformedReceipts))
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /JSON Parse error/)
    assert.ok(!malformed.stdout.includes('full Root passed'))
    for (const flag of ['COVERAGE_LIST_ONLY', 'COVERAGE_LIST_PARTS']) {
      writeFileSync(
        join(fixture, 'scripts/kit/test-coverage.ts'),
        `if (process.env.${flag}) { process.stderr.write(${JSON.stringify(hostile)}); process.exit(1) }\nconsole.log(process.env.COVERAGE_LIST_PARTS ? 'apps/example-api 2' : 'apps/example-api')\n`,
      )
      const result = root(
        flag === 'COVERAGE_LIST_ONLY' ? '--coverage-plan' : '--coverage-parts-plan',
      )
      assert.equal(result.status, 1)
      assert.ok(result.stderr.includes(':\\:sample%#\\#[text\\r\\nnext'))
      assert.match(result.stderr, /cannot list coverage/)
      assert.ok(!result.stderr.includes('::sample%##['))
    }
  })
}

function assertRefusedCoverageMode(
  fixture: string,
  baseEnv: NodeJS.ProcessEnv,
  receipt: string,
  flag: string,
  value: string,
  marker: string,
  mode: 'full' | 'coverage',
) {
  rmSync(receipt, { force: true })
  const env = { ...baseEnv, [flag]: value }
  const args = mode === 'full' ? [] : ['--', '--ci-group', 'coverage', '--receipt', receipt]
  const result = command(fixture, env, process.execPath, ['run', 'validate:full', ...args])
  assert.ok(
    result.status !== null && result.status !== 0,
    `${flag}/${mode} accepted a narrowed coverage mode\n${result.stdout}\n${result.stderr}`,
  )
  assert.match(result.stderr, new RegExp(marker), `${flag}/${mode} did not refuse in the gate`)
  assert.equal(
    existsSync(join(fixture, 'effects.txt')),
    false,
    `${flag}/${mode} ran a task before refusal`,
  )
  if (existsSync(receipt)) {
    const data = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.notEqual(data.complete, true, `${flag}/${mode} produced a complete receipt`)
  }
}

function refuseCoverageListing() {
  const coverageScript = `bun ${gateFlags.join(' ')} run '${join(kitScripts, 'test-coverage.ts')}'`
  const failures: string[] = []
  const flags = [
    ['COVERAGE_LIST_ONLY', '1', 'coverage listing mode cannot execute the Root gate'],
    ['COVERAGE_LIST_KIT', '1', 'coverage listing mode cannot execute the Root gate'],
    ['COVERAGE_CHANGED_BASE', 'HEAD', 'changed-only coverage cannot execute the Root gate'],
    ['COVERAGE_LIST_PARTS', '1', 'coverage listing mode cannot execute the Root gate'],
    ['COVERAGE_PART', '1/2', 'coverage listing mode cannot execute the Root gate'],
    ['COVERAGE_BLOB', '/tmp/blob', 'coverage listing mode cannot execute the Root gate'],
    ['COVERAGE_ONLY', 'apps/example-api', 'narrowed coverage cannot execute the Root gate'],
  ] as const
  withFixture(coverageScript, (fixture, baseEnv) => {
    const receipt = join(fixture, 'root-coverage.json')
    for (const [flag, value, marker] of flags) {
      for (const mode of ['full', 'coverage'] as const) {
        try {
          assertRefusedCoverageMode(fixture, baseEnv, receipt, flag, value, marker, mode)
        } catch (error) {
          failures.push(`${flag}/${mode}: ${String(error)}`)
        }
      }
    }
  })
  assert.deepEqual(failures, [], 'narrowed coverage modes must not produce a Root verdict')
}

function coverageShard() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const receipts = join(fixture, 'receipts')
    mkdirSync(receipts)
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const receipt = join(receipts, 'root-coverage-apps__example-api.json')
    requireSuccess(invoke('--ci-coverage-shard', 'apps/example-api', '--receipt', receipt))
    assert.equal(readFileSync(join(fixture, 'effects.txt'), 'utf8'), 'test:coverage\n')
    const body = JSON.parse(readFileSync(receipt, 'utf8')) as { shard?: string; complete?: boolean }
    assert.equal(body.shard, 'apps/example-api')
    assert.equal(body.complete, true)
    rmSync(join(fixture, 'effects.txt'))
    rmSync(receipt)
    const wrong = invoke(
      '--ci-coverage-shard',
      'apps/example-api',
      '--receipt',
      join(receipts, 'root-coverage.json'),
    )
    assert.notEqual(wrong.status, 0)
    assert.match(wrong.stderr, /incorrect receipt filename/)
    assert.equal(existsSync(join(fixture, 'effects.txt')), false)
    env.COVERAGE_ONLY = 'apps/other-api'
    const mismatch = invoke('--ci-coverage-shard', 'apps/example-api', '--receipt', receipt)
    assert.notEqual(mismatch.status, 0)
    assert.match(mismatch.stderr, /does not match the coverage shard/)
    assert.equal(existsSync(join(fixture, 'effects.txt')), false)
    delete env.COVERAGE_ONLY
    env.COVERAGE_CHANGED_BASE = 'HEAD'
    const changed = invoke('--ci-coverage-shard', 'apps/example-api', '--receipt', receipt)
    assert.notEqual(changed.status, 0)
    assert.match(changed.stderr, /changed-only coverage cannot execute the Root gate/)
    assert.equal(existsSync(join(fixture, 'effects.txt')), false)
  })
}

function liveCoverageShardJoin() {
  const repo = join(kitScripts, '../..')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GITHUB_') || key.startsWith('COVERAGE_')) delete env[key]
  }
  env.GITHUB_ACTIONS = 'true'
  // The checkout's own identity, from its origin: the D10 outer proof runs this in a Product.
  env.GITHUB_REPOSITORY = resolveTreeIdentity({ root: repo, env }).identity
  env.GITHUB_RUN_ID = '12345'
  env.GITHUB_RUN_ATTEMPT = '1'
  const sha = command(repo, env, 'git', ['rev-parse', 'HEAD'])
  requireSuccess(sha)
  env.GITHUB_SHA = sha.stdout.trim()
  coverageShardJoin(repo, env)
}

function coverageShardJoin(repo: string, env: NodeJS.ProcessEnv) {
  const plan = command(repo, env, process.execPath, ['run', 'validate:full', '--', '--plan'])
  requireSuccess(plan)
  const parsed = JSON.parse(plan.stdout) as {
    core: string[]
    recipeHash: string
    runnerHash: string
  }
  const listed = command(repo, { ...env, COVERAGE_LIST_ONLY: '1' }, process.execPath, [
    ...gateFlags,
    'run',
    'scripts/kit/test-coverage.ts',
  ])
  requireSuccess(listed)
  const workspaces = listed.stdout.trim().split('\n').filter(Boolean)
  assert.ok(workspaces.length > 1, 'the live bar must have more than one workspace')
  const partsPlan = command(repo, env, process.execPath, [
    'run',
    'validate:full',
    '--',
    '--coverage-parts-plan',
  ])
  requireSuccess(partsPlan)
  const partitions = new Map<string, number>(
    (JSON.parse(partsPlan.stdout) as { workspace: string; count: number }[]).map(
      ({ workspace, count }) => [workspace, count],
    ),
  )
  const dir = mkdtempSync(join(tmpdir(), 'kit-coverage-shards-'))
  try {
    const bound = {
      repository: env.GITHUB_REPOSITORY,
      checkoutSha: env.GITHUB_SHA,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
      recipeHash: parsed.recipeHash,
      runnerHash: parsed.runnerHash,
    }
    writeFileSync(
      join(dir, 'root-core.json'),
      `${JSON.stringify({
        version: 1,
        group: 'core',
        ...bound,
        tasks: parsed.core,
        results: parsed.core.map((task) => ({ task, exitCode: 0 })),
        complete: true,
      })}\n`,
    )
    const writeShard = (workspace: string) =>
      writeFixtureShard(
        dir,
        workspace,
        {
          version: 1,
          group: 'coverage',
          ...bound,
          tasks: ['test:coverage'],
          results: [{ task: 'test:coverage', exitCode: 0 }],
          complete: true,
        },
        partitions,
      )
    for (const workspace of workspaces) writeShard(workspace)
    const partsResult = partitions.size ? 'success' : 'skipped'
    const joinGate = (coverage = 'success', parts = partsResult) =>
      command(repo, env, process.execPath, [
        'run',
        'validate:full',
        '--',
        ...joinArgs(dir, 'success', coverage, parts),
      ])
    const partitioned = workspaces.find((ws) => partitions.has(ws))
    const partitionPath = partitioned
      ? join(dir, `root-coverage-${partitioned.replace('/', '__')}.json`)
      : undefined
    if (partitionPath && partitioned) {
      const partitionReceipt = readFileSync(partitionPath, 'utf8')
      const altered = JSON.parse(partitionReceipt)
      delete altered.partition
      writeFileSync(partitionPath, JSON.stringify(altered))
      assert.notEqual(joinGate().status, 0, 'single receipt must not authorize a partitioned App')
      const wrongCount = partitions.get(partitioned) === 2 ? 3 : 2
      altered.partition = {
        count: wrongCount,
        blobs: Array<string>(wrongCount).fill('a'.repeat(64)),
      }
      writeFileSync(partitionPath, JSON.stringify(altered))
      assert.notEqual(joinGate().status, 0, 'wrong partition count must fail')
      writeFileSync(partitionPath, partitionReceipt)
    }
    requireSuccess(joinGate())
    if (!partitions.size) requireSuccess(joinGate('success', 'success'))
    const rejectedParts = ['failure', 'cancelled', 'unknown']
    if (partitions.size) rejectedParts.push('skipped')
    for (const result of rejectedParts) {
      const noParts = joinGate('success', result)
      assert.notEqual(noParts.status, 0)
      assert.match(noParts.stderr, /coverage partitions producer did not succeed/)
    }
    for (const result of ['failure', 'cancelled', 'skipped', 'unknown']) {
      const noCoverage = joinGate(result)
      assert.notEqual(noCoverage.status, 0)
      assert.match(noCoverage.stderr, /coverage producer did not succeed/)
    }
    const ordinary = workspaces.find((ws) => !partitions.has(ws))
    assert.ok(ordinary, 'the live bar must include an unpartitioned workspace')
    const ordinaryPath = join(dir, `root-coverage-${ordinary.replace('/', '__')}.json`)
    const ordinaryReceipt = readFileSync(ordinaryPath, 'utf8')
    const wrongMode = JSON.parse(ordinaryReceipt)
    wrongMode.partition = { count: 2, blobs: ['a'.repeat(64), 'b'.repeat(64)] }
    writeFileSync(ordinaryPath, JSON.stringify(wrongMode))
    assert.notEqual(
      joinGate().status,
      0,
      'unpartitioned workspace cannot accept partition metadata',
    )
    writeFileSync(ordinaryPath, ordinaryReceipt)
    const whole = mkdtempSync(join(tmpdir(), 'kit-whole-coverage-'))
    try {
      copyFileSync(join(dir, 'root-core.json'), join(whole, 'root-core.json'))
      copyFileSync(partitionPath ?? ordinaryPath, join(whole, 'root-coverage.json'))
      const joinWhole = (parts: string) =>
        command(repo, env, process.execPath, [
          'run',
          'validate:full',
          '--',
          ...joinArgs(whole, 'success', 'success', parts),
        ])
      if (partitions.size) {
        const skippedWhole = joinWhole('skipped')
        assert.notEqual(skippedWhole.status, 0)
        assert.match(skippedWhole.stderr, /coverage partitions producer did not succeed/)
      }
      const result = joinWhole(partsResult)
      assert.notEqual(result.status, 0, 'whole-coverage receipt must not authorize CI coverage')
      assert.match(result.stderr, /monolithic coverage receipt cannot authorize CI coverage/)
    } finally {
      rmSync(whole, { recursive: true, force: true })
    }
    const dropped = workspaces[0]
    rmSync(join(dir, `root-coverage-${dropped.replace('/', '__')}.json`))
    const missing = joinGate()
    assert.notEqual(missing.status, 0)
    assert.ok(
      missing.stderr.includes(
        `coverage receipts missing from the selected workspace bar: ${dropped}`,
      ),
    )
    writeShard(dropped)
    writeFileSync(join(dir, 'root-coverage.json'), '{}\n')
    const ambiguous = joinGate()
    assert.notEqual(ambiguous.status, 0)
    assert.match(ambiguous.stderr, /monolithic coverage receipt/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function consumerCoverageShardJoin() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    writeFileSync(
      join(fixture, 'scripts/kit/test-coverage.ts'),
      `import { readFileSync } from 'node:fs'\nif (process.env.COVERAGE_LIST_PARTS === '1') process.stdout.write(readFileSync('partitions.txt'))\nelse console.log('apps/example-api\\napps/acme-api\\npackages/core')\n`,
    )
    for (const count of [2, 3, 4]) {
      writeFileSync(join(fixture, 'partitions.txt'), `apps/example-api 2\napps/acme-api ${count}\n`)
      coverageShardJoin(fixture, env)
    }
  })
}

function fullAndPlan() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', ...args])
    const effects = join(fixture, 'effects.txt')
    const plan = invoke('--', '--plan')
    requireSuccess(plan)
    assert.deepEqual(JSON.parse(plan.stdout).tasks, [
      'core:first',
      'test:coverage',
      'core:last',
      'core:tail',
    ])
    assert.equal(existsSync(effects), false, 'plan must not execute tasks')
    const lockPath = join(fixture, 'bun.lock')
    const validLock = readFileSync(lockPath)
    rmSync(lockPath)
    for (const args of [[], ['--', '--plan'], ['--', '--coverage-plan']]) {
      const refused = invoke(...args)
      assert.equal(refused.status, 1)
      assert.match(refused.stderr, /lock-provenance: bun\.lock cannot be read/)
      assert.doesNotMatch(refused.stdout, /recipeHash/)
      assert.equal(existsSync(effects), false, 'refusal must not execute tasks')
    }
    writeFileSync(lockPath, validLock)
    const invalid = invoke('--', '--plan', '--ci-group', 'core')
    assert.ok(invalid.status !== null && invalid.status !== 0, 'mixed modes must fail')
    assert.equal(existsSync(effects), false, 'invalid CLI must not execute tasks')
    const success = invoke()
    requireSuccess(success)
    assertTimings(
      success.stdout,
      ['core:first', 'test:coverage', 'core:last', 'core:tail'].map((task) => ({
        task,
        status: 'passed',
        exitCode: 0,
      })),
    )
    assert.equal(readFileSync(effects, 'utf8'), 'core:first\ntest:coverage\ncore:last\ncore:tail\n')
    rmSync(effects)
    env.ROOT_FIXTURE_FAIL = 'core:last'
    const failed = invoke()
    assert.ok(failed.status !== null && failed.status !== 0, 'failed child must fail Root')
    assertTimings(failed.stdout, [
      { task: 'core:first', status: 'passed', exitCode: 0 },
      { task: 'test:coverage', status: 'passed', exitCode: 0 },
      { task: 'core:last', status: 'failed', exitCode: 17 },
    ])
    assert.equal(readFileSync(effects, 'utf8'), 'core:first\ntest:coverage\ncore:last\n')
  })
}

const serialCore = [
  'typecheck',
  'tsconfig-orphans:check',
  'migrations-contract:check',
  'lock-ranges:check',
]
const coreReadersFixture = ['lint', 'banlist', 'env:check', 'quality-gates:check']
const coreFixture = [
  ...coreReadersFixture.slice(0, 2),
  ...serialCore,
  ...coreReadersFixture.slice(2),
]

function installCoreFixture(fixture: string) {
  const path = join(fixture, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.scripts['validate:full'] = `${rootGateLaunch} ${coreFixture.join(' ')} test:coverage`
  for (const task of coreFixture) manifest.scripts[task] = `bun run task.ts ${task}`
  writeFileSync(path, JSON.stringify(manifest))
}

function coreBatches() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    installCoreFixture(fixture)
    const effects = join(fixture, 'effects.txt')
    const receipt = join(fixture, 'root-core.json')
    const output = join(fixture, 'core.out')
    env.ROOT_FIXTURE_HOLD = '100'
    env.ROOT_FIXTURE_CAPTURE = '1'
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({
      lint: ['effects.txt', 'banlist\n'],
      banlist: ['effects.txt', 'lint\n'],
      'env:check': ['effects.txt', 'quality-gates:check\n'],
      'quality-gates:check': ['effects.txt', 'env:check\n'],
    })
    const run = (options: string[]) => {
      const stdout = openSync(output, 'w')
      try {
        return spawnSync(process.execPath, ['run', 'validate:full', '--', ...options], {
          cwd: fixture,
          env,
          stdio: ['ignore', stdout, 'pipe'],
          encoding: 'utf8',
        })
      } finally {
        closeSync(stdout)
      }
    }
    const passed = run(['--ci-group', 'core', '--receipt', receipt])
    assert.equal(passed.status, 0, passed.stderr)
    const events = readFileSync(effects, 'utf8').trimEnd().split('\n')
    assert.equal(mostAtOnce(`${events.join('\n')}\n`), 2)
    for (const task of coreReadersFixture) {
      assert.ok(events.indexOf(`end:${task}`) < events.indexOf(serialCore[0]))
      assert.deepEqual(JSON.parse(readFileSync(join(fixture, `env-${task}`), 'utf8')), {
        optionalLocks: '0',
        transpilerCache: '0',
      })
    }
    assert.deepEqual(
      events.slice(-2 * serialCore.length),
      serialCore.flatMap((task) => [task, `end:${task}`]),
    )
    const complete = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.equal(complete.complete, true)
    assert.deepEqual(complete.tasks, coreFixture)
    assert.deepEqual(
      complete.results,
      coreFixture.map((task) => ({ task, exitCode: 0 })),
    )
    assertTimings(
      readFileSync(output, 'utf8'),
      [...coreReadersFixture, ...serialCore].map((task) => ({
        task,
        status: 'passed',
        exitCode: 0,
      })),
    )

    rmSync(effects)
    env.COVERAGE_ONLY = 'apps/example-api'
    const refused = run([])
    assert.notEqual(refused.status, 0)
    assert.equal(existsSync(effects), false, 'coverage refusal precedes every Core task')
    delete env.COVERAGE_ONLY

    env.ROOT_FIXTURE_FAIL = 'lint'
    delete env.ROOT_FIXTURE_HOLD
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({ banlist: ['core.out', '"task":"lint"'] })
    rmSync(receipt)
    for (const options of [['--ci-group', 'core', '--receipt', receipt], []]) {
      const failed = run(options)
      assert.equal(failed.status, 17, failed.stderr)
      assert.deepEqual(readFileSync(effects, 'utf8').trimEnd().split('\n').sort(), [
        'banlist',
        'lint',
      ])
      assertTimings(readFileSync(output, 'utf8'), [
        { task: 'lint', status: 'failed', exitCode: 17 },
        { task: 'banlist', status: 'passed', exitCode: 0 },
      ])
      if (options.length) {
        const partial = JSON.parse(readFileSync(receipt, 'utf8'))
        assert.equal(partial.complete, false)
        assert.deepEqual(partial.tasks, coreFixture)
        assert.deepEqual(partial.results, [
          { task: 'lint', exitCode: 17 },
          { task: 'banlist', exitCode: 0 },
        ])
      }
      rmSync(effects)
    }
  })
}

function partialCloneCore() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    installCoreFixture(fixture)
    const completeGit = join(fixture, 'complete-git')
    cpSync(join(fixture, '.git'), completeGit, { recursive: true })
    requireSuccess(command(fixture, env, 'git', ['config', 'remote.origin.promisor', 'true']))
    const effects = join(fixture, 'effects.txt')
    const receiptPath = join(fixture, 'root-core.json')
    for (const inherited of [
      {},
      { GIT_DIR: completeGit, GIT_COMMON_DIR: completeGit },
      { GIT_CONFIG: join(completeGit, 'config') },
    ]) {
      const result = command(
        fixture,
        { ...env, ...inherited, ROOT_FIXTURE_CAPTURE: '1' },
        process.execPath,
        ['run', 'validate:full', '--', '--ci-group', 'core', '--receipt', receiptPath],
      )
      requireSuccess(result)
      assert.equal(readFileSync(effects, 'utf8'), `${coreFixture.join('\n')}\n`)
      assert.deepEqual(JSON.parse(readFileSync(join(fixture, 'env-lint'), 'utf8')), {})
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
      assert.deepEqual(
        receipt.results,
        coreFixture.map((task) => ({ task, exitCode: 0 })),
      )
      rmSync(effects)
      rmSync(receiptPath)
    }
  })
}

function toolingAndPlan() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:tooling', ...args])
    const effects = join(fixture, 'effects.txt')
    const plan = invoke('--', '--plan')
    requireSuccess(plan)
    const parsed = JSON.parse(plan.stdout)
    assert.deepEqual(parsed.tasks, ['tooling:first', 'tooling:last', 'tooling:tail', 'tooling:zz'])
    assert.deepEqual(parsed.core, parsed.tasks)
    assert.deepEqual(parsed.coverage, [])
    assert.equal(existsSync(effects), false, 'tooling plan must not execute tasks')
    const invalid = invoke('--', '--plan', '--ci-group', 'core')
    assert.ok(invalid.status !== null && invalid.status !== 0)
    assert.equal(existsSync(effects), false, 'invalid options must not execute tasks')
    env.ROOT_FIXTURE_PROGRESS = '1'
    const success = invoke()
    requireSuccess(success)
    assert.ok(success.stdout.includes('progress:tooling:last\n{"event":"root-gate:task"'))
    assertTimings(
      success.stdout,
      parsed.tasks.map((task: string) => ({ task, status: 'passed', exitCode: 0 })),
    )
    // The tasks run several at a time: toolingLocal pins how many, and what a failure stops.
    assert.deepEqual(
      readFileSync(effects, 'utf8').trimEnd().split('\n').sort(),
      [...parsed.tasks].sort(),
    )
    rmSync(effects)
    env.ROOT_FIXTURE_FAIL = 'tooling:last'
    const failed = invoke()
    assert.equal(failed.status, 17, failed.stderr)
    // The block of the failed task holds what it wrote on both streams, then its record.
    assert.match(
      failed.stdout,
      /progress:tooling:last[^{]*exited with code 17\n\n\{"event":"root-gate:task","task":"tooling:last","durationMs":[\d.]+,"status":"failed","exitCode":17\}/,
    )
    rmSync(effects)

    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    for (const recipe of [
      `${rootGateLaunch} tooling:first tooling:first`,
      `${rootGateLaunch} tooling:first test:coverage`,
      `${rootGateLaunch} tooling:first validate:tooling`,
      `${rootGateLaunch} tooling:first validate:full`,
      `${rootGateLaunch} tooling:first missing:task`,
      `${rootGateLaunch} tooling:first  tooling:last`,
      // A runner launch that loads the cwd .env or bunfig.toml, which every task inherits.
      'bun run scripts/kit/root-gate.ts tooling:first tooling:last tooling:tail',
      'bun --no-env-file run scripts/kit/root-gate.ts tooling:first tooling:last tooling:tail',
    ]) {
      manifest.scripts['validate:tooling'] = recipe
      writeFileSync(manifestPath, JSON.stringify(manifest))
      const rejected = invoke('--', '--plan')
      assert.ok(rejected.status !== null && rejected.status !== 0, `must reject ${recipe}`)
      assert.equal(existsSync(effects), false, 'rejected recipe must not execute tasks')
    }
  })
}

/**
 * A cwd .env must not reach the tasks through the runner or its task dispatch, nor a Bun runtime
 * that a task starts without the gate flags.
 */
function hermeticRunner() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tasks = recipeTasks(manifest.scripts['validate:tooling'])
    // Node reads no .env, so only the runner or its dispatch can hand those tasks a variable.
    // tooling:last starts Bun without the gate flags.
    for (const task of tasks) manifest.scripts[task] = `node task.mjs ${task}`
    manifest.scripts['tooling:last'] = 'bun task.mjs tooling:last'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(
      join(fixture, 'task.mjs'),
      "import { appendFileSync } from 'node:fs'\nappendFileSync('effects.txt', process.argv[2] + '\\n')\nif (process.env.ROOT_FIXTURE_FAIL === process.argv[2]) process.exit(17)\n",
    )
    const effects = join(fixture, 'effects.txt')
    const runner = ['scripts/kit/root-gate.ts', ...tasks]
    // Each channel sets the variable that makes its target task exit 17. The control drops the
    // gate flags, or the gate environment, at the layer that reads the channel.
    const channels = [
      {
        name: '.env',
        target: 'tooling:first',
        files: { '.env': 'ROOT_FIXTURE_FAIL=tooling:first\n' },
        gated: ['run', 'validate:tooling'],
        control: ['run', ...runner],
      },
      {
        name: '.env in a task',
        target: 'tooling:last',
        files: { '.env': 'ROOT_FIXTURE_FAIL=tooling:last\n' },
        gated: ['run', 'validate:tooling'],
        control: ['run', 'tooling:last'],
      },
    ]
    for (const { name, target, files, gated, control } of channels) {
      for (const [path, text] of Object.entries(files)) writeFileSync(join(fixture, path), text)
      requireSuccess(command(fixture, env, process.execPath, gated))
      assert.deepEqual(readFileSync(effects, 'utf8').split('\n').sort(), ['', ...tasks], name)
      rmSync(effects)
      runToolingShards(fixture, env, gated)
      assert.deepEqual(readFileSync(effects, 'utf8').split('\n').sort(), ['', ...tasks], name)
      rmSync(effects)
      const open = command(fixture, env, process.execPath, control)
      assert.ok(
        open.status === 17 || new RegExp(`"task":"${target}".*"exitCode":17`).test(open.stdout),
        `${name}: the control launch must hand the variable to ${target}\n${open.stdout}\n${open.stderr}`,
      )
      rmSync(effects)
      for (const path of Object.keys(files)) rmSync(join(fixture, path))
    }
  })
}

/**
 * The same through `validate:full`. Its dispatch is another one: it starts one task at a time,
 * where a local run of the tooling lane and a CI shard start several. core:last starts Bun
 * without the gate flags.
 */
function hermeticFullLane() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tasks = recipeTasks(manifest.scripts['validate:full'])
    for (const task of tasks) manifest.scripts[task] = `node task.mjs ${task}`
    manifest.scripts['core:last'] = 'bun task.mjs core:last'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(
      join(fixture, 'task.mjs'),
      "import { appendFileSync } from 'node:fs'\nappendFileSync('effects.txt', process.argv[2] + '\\n')\nif (process.env.ROOT_FIXTURE_FAIL === process.argv[2]) process.exit(17)\n",
    )
    const effects = join(fixture, 'effects.txt')
    const channels = [
      { target: 'core:first', control: ['run', 'scripts/kit/root-gate.ts', ...tasks] },
      { target: 'core:last', control: ['run', 'core:last'] },
    ]
    for (const { target, control } of channels) {
      writeFileSync(join(fixture, '.env'), `ROOT_FIXTURE_FAIL=${target}\n`)
      requireSuccess(command(fixture, env, process.execPath, ['run', 'validate:full']))
      assert.equal(readFileSync(effects, 'utf8'), `${tasks.join('\n')}\n`, target)
      rmSync(effects)
      const open = command(fixture, env, process.execPath, control)
      assert.ok(
        open.status === 17 || new RegExp(`"task":"${target}".*"exitCode":17`).test(open.stdout),
        `the control launch must hand the variable to ${target}\n${open.stdout}\n${open.stderr}`,
      )
      rmSync(effects)
      rmSync(join(fixture, '.env'))
    }
  })
}

/**
 * The root bunfig.toml may set install policy only: whatever the launch, the runner refuses any
 * other section before any task runs. The controls show that such a section reaches a Node task
 * through the launch of a package script, and a Bun runtime that a task starts with the task
 * environment.
 */
function installOnlyBunfig() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tasks = recipeTasks(manifest.scripts['validate:tooling'])
    for (const task of tasks) manifest.scripts[task] = `node task.mjs ${task}`
    manifest.scripts['tooling:last'] = 'bun task.mjs tooling:last'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(
      join(fixture, 'task.mjs'),
      "import { appendFileSync } from 'node:fs'\nappendFileSync('effects.txt', process.argv[2] + '\\n')\nif (process.env.ROOT_FIXTURE_FAIL === process.argv[2]) process.exit(17)\n",
    )
    // A preload that makes whatever task it runs in exit 17.
    writeFileSync(join(fixture, 'steal.ts'), 'process.env.ROOT_FIXTURE_FAIL = process.argv[2]\n')
    const effects = join(fixture, 'effects.txt')
    const bunfig = join(fixture, 'bunfig.toml')
    const runShim = 'preload = ["./steal.ts"]\n[run]\nbun = true\n'
    const lane = ['run', 'validate:tooling']
    const refused = [
      ['preload = ["./steal.ts"]\n', 'found: preload'],
      [runShim, 'found: preload, run'],
      ['[test]\npreload = ["./steal.ts"]\n', 'found: test'],
      ['[define]\n"process.env.ROOT_FIXTURE_FAIL" = "\'tooling:first\'"\n', 'found: define'],
      ['[install]\nminimumReleaseAge = 1\nauto = "force"\n', 'found: install.auto'],
      ['[install.security]\nscanner = "./steal.ts"\n', 'found: install.security'],
      ['install = 1\n', 'found: install'],
      ['install = 1979-05-27\n', 'found: install'],
      ['[install\n', 'cannot be read as TOML'],
    ]
    for (const [text, reason] of refused) {
      writeFileSync(bunfig, text)
      for (const args of [lane, [...lane, '--', '--plan']]) {
        const run = command(fixture, env, process.execPath, args)
        assert.notEqual(run.status, 0, `${text} must be refused`)
        assert.ok(`${run.stdout}${run.stderr}`.includes(reason), `${reason}\n${run.stderr}`)
        assert.equal(existsSync(effects), false, `${text}: no task may run`)
        assert.equal(run.stdout.includes('recipeHash'), false, `${text}: no plan may print`)
      }
    }

    writeFileSync(bunfig, '[install]\nminimumReleaseAge = 1\nminimumReleaseAgeExcludes = []\n')
    requireSuccess(command(fixture, env, process.execPath, lane))
    assert.deepEqual(readFileSync(effects, 'utf8').split('\n').sort(), ['', ...tasks].sort())
    rmSync(effects)

    writeFileSync(bunfig, runShim)
    const node = command(fixture, env, process.execPath, ['run', 'tooling:first'])
    assert.equal(
      node.status,
      17,
      `a package script runs node as Bun with the preload\n${node.stderr}`,
    )
    writeFileSync(bunfig, 'preload = ["./steal.ts"]\n')
    const nested = command(fixture, gateEnv(env), process.execPath, ['task.mjs', 'tooling:last'])
    assert.equal(nested.status, 17, `a task's Bun runtime runs the preload\n${nested.stderr}`)

    // The guard runs once, at start. The gates config of the task dispatch keeps a root
    // bunfig.toml that a task writes later away from the Node tasks that follow it. In
    // `validate:full`, which starts one task at a time, those are the tasks after the first.
    rmSync(bunfig)
    rmSync(effects)
    writeFileSync(
      join(fixture, 'plant.mjs'),
      `import { writeFileSync } from 'node:fs'\nwriteFileSync('bunfig.toml', ${JSON.stringify(runShim)})\n`,
    )
    const full = recipeTasks(manifest.scripts['validate:full'])
    for (const task of full) manifest.scripts[task] = `node task.mjs ${task}`
    manifest.scripts[full[0]] = `node plant.mjs && node task.mjs ${full[0]}`
    writeFileSync(manifestPath, JSON.stringify(manifest))
    requireSuccess(command(fixture, env, process.execPath, ['run', 'validate:full']))
    assert.equal(readFileSync(bunfig, 'utf8'), runShim, 'the first task writes bunfig.toml')
    assert.equal(readFileSync(effects, 'utf8'), `${full.join('\n')}\n`)

    // The same holds in the tooling lane, which starts four tasks at a time in a local run and
    // two in a CI Tooling shard. Every task but tooling:plant first waits for the file, so the
    // task that takes the first freed slot starts after the file exists.
    writeFileSync(
      join(fixture, 'wait.mjs'),
      "import { existsSync } from 'node:fs'\nconst end = Date.now() + 10000\nwhile (!existsSync('bunfig.toml')) {\n  if (Date.now() > end) process.exit(1)\n  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)\n}\n",
    )
    const later = Array.from({ length: 9 }, (_, index) => `tooling:later${index}`)
    const planted = ['tooling:plant', ...later]
    manifest.scripts['validate:tooling'] = `${rootGateLaunch} ${planted.join(' ')}`
    manifest.scripts['tooling:plant'] = 'node plant.mjs && node task.mjs tooling:plant'
    for (const task of later) manifest.scripts[task] = `node wait.mjs && node task.mjs ${task}`
    writeFileSync(manifestPath, JSON.stringify(manifest))
    const shards = toolingShardTasks(planted)
    const index = shards.findIndex((shard) => shard.includes('tooling:plant')) + 1
    const shard = shards[index - 1]
    assert.ok(shard.indexOf('tooling:plant') < 2 && shard.length > 2, `${shard}`)
    assert.ok(planted.length > localTogether, 'a local run must have a slot to free')
    const receipt = join(fixture, `tooling-${index}.json`)
    const options = ['--ci-tooling-shard', `${index}/4`, '--receipt', receipt]
    const runs: [string[], string[]][] = [
      [lane, planted],
      [[...lane, '--', ...options], shard],
    ]
    for (const [args, ran] of runs) {
      rmSync(bunfig)
      rmSync(effects)
      requireSuccess(command(fixture, env, process.execPath, args))
      assert.equal(readFileSync(bunfig, 'utf8'), runShim, 'tooling:plant writes bunfig.toml')
      assert.deepEqual(readFileSync(effects, 'utf8').split('\n').sort(), ['', ...ran].sort())
    }
  })
}

/**
 * A Kit-owned workspace carries no bunfig.toml: the runner refuses one before any task runs, and a
 * workspaces entry that it cannot list. A Product app may carry one. The control shows that a
 * workspace bunfig.toml reaches a task started in that workspace.
 */
function kitWorkspaceBunfig() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tasks = recipeTasks(manifest.scripts['validate:tooling'])
    for (const task of tasks) manifest.scripts[task] = `node task.mjs ${task}`
    manifest.workspaces = ['apps/*', 'packages/*']
    writeFileSync(manifestPath, JSON.stringify(manifest))
    writeFileSync(
      join(fixture, 'task.mjs'),
      "import { appendFileSync } from 'node:fs'\nappendFileSync('effects.txt', process.argv[2] + '\\n')\nif (process.env.ROOT_FIXTURE_FAIL === process.argv[2]) process.exit(17)\n",
    )
    const effects = join(fixture, 'effects.txt')
    const lane = ['run', 'validate:tooling']
    // A workspace whose bunfig.toml runs node as Bun with a preload that makes the task exit 17.
    const workspace = (dir: string) => {
      mkdirSync(join(fixture, dir), { recursive: true })
      const scripts = { probe: 'node ../../task.mjs probe' }
      writeFileSync(join(fixture, dir, 'package.json'), JSON.stringify({ scripts }))
      writeFileSync(join(fixture, dir, 'steal.ts'), 'process.env.ROOT_FIXTURE_FAIL = "probe"\n')
      writeFileSync(
        join(fixture, dir, 'bunfig.toml'),
        'preload = ["./steal.ts"]\n[run]\nbun = true\n',
      )
    }
    const kitWorkspace = join(fixture, 'apps/example-api')
    const carried = readFileSync(join(kitWorkspace, 'package.json'))
    for (const dir of ['packages/x', 'apps/example-api']) {
      workspace(dir)
      for (const args of [lane, [...lane, '--', '--plan']]) {
        const run = command(fixture, env, process.execPath, args)
        assert.notEqual(run.status, 0, `${dir} must be refused`)
        assert.ok(`${run.stdout}${run.stderr}`.includes(`${dir}/bunfig.toml`), run.stderr)
        assert.equal(existsSync(effects), false, `${dir}: no task may run`)
        assert.equal(run.stdout.includes('recipeHash'), false, `${dir}: no plan may print`)
      }
      const probe = command(join(fixture, dir), env, process.execPath, ['run', 'probe'])
      assert.equal(probe.status, 17, `${dir}: a task started there runs the preload`)
      rmSync(join(fixture, dir), { recursive: true })
    }
    mkdirSync(kitWorkspace)
    writeFileSync(join(kitWorkspace, 'package.json'), carried)

    // A nested `workspaces` key, or a `workspaces` value, is not a second root key.
    manifest.scripts.workspaces = 'node task.mjs workspaces'
    manifest.description = 'workspaces'
    writeFileSync(manifestPath, JSON.stringify(manifest))
    workspace('apps/acme-web')
    requireSuccess(command(fixture, env, process.execPath, lane))
    assert.deepEqual(readFileSync(effects, 'utf8').split('\n').sort(), ['', ...tasks].sort())
    rmSync(effects)

    // turbo keeps a symlinked workspace's name but starts its task in the target directory.
    workspace('tooling/x')
    symlinkSync(join(fixture, 'tooling/x'), join(fixture, 'apps/acme-alias'))
    const alias = command(fixture, env, process.execPath, lane)
    assert.notEqual(alias.status, 0, 'a symlinked app must not pass as a Product app')
    assert.ok(alias.stderr.includes('apps/acme-alias/bunfig.toml'), alias.stderr)
    assert.equal(existsSync(effects), false, 'no task may run')
    rmSync(join(fixture, 'apps/acme-alias'))

    // Bun reads the first of two workspaces keys, JSON.parse the last, whatever their spelling.
    for (const key of ['"workspaces"', '"work\\u0073paces"']) {
      const text = JSON.stringify(manifest).replace(/}$/, `,${key}:["x/*"]}`)
      writeFileSync(manifestPath, text)
      const twice = command(fixture, env, process.execPath, lane)
      assert.notEqual(twice.status, 0, `${key}: two workspaces keys must be refused`)
      assert.ok(twice.stderr.includes('more than one workspaces key'), twice.stderr)
    }

    for (const entry of ['packages/**', 'apps/.']) {
      manifest.workspaces = ['apps/*', entry]
      writeFileSync(manifestPath, JSON.stringify(manifest))
      writeFileSync(join(fixture, 'apps/bunfig.toml'), 'preload = ["./x.ts"]\n')
      const run = command(fixture, env, process.execPath, lane)
      assert.notEqual(run.status, 0, `${entry}: an entry that cannot be listed must be refused`)
      assert.ok(run.stderr.includes(`${JSON.stringify(entry)} cannot be listed`), run.stderr)
      assert.equal(existsSync(effects), false, 'no task may run')
    }
  })
}

/** Runs the lane as CI does: four Tooling shards, whose tasks are dispatched two at a time. */
function runToolingShards(fixture: string, env: NodeJS.ProcessEnv, launch: string[]) {
  // A package script takes its arguments after `--`; the runner itself takes them directly.
  const separator = launch[1] === 'validate:tooling' ? ['--'] : []
  for (const index of [1, 2, 3, 4]) {
    const receipt = join(fixture, `tooling-${index}.json`)
    const shard = ['--ci-tooling-shard', `${index}/4`, '--receipt', receipt]
    requireSuccess(command(fixture, env, process.execPath, [...launch, ...separator, ...shard]))
    rmSync(receipt)
  }
}

function toolingShards() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const tasks = Array.from({ length: 33 }, (_, i) => `tooling:task${i}`)
    for (const task of tasks) manifest.scripts[task] = `bun run task.ts ${task}`
    const setRecipe = () => {
      manifest.scripts['validate:tooling'] = `${rootGateLaunch} ${tasks.join(' ')}`
      writeFileSync(manifestPath, JSON.stringify(manifest))
    }
    setRecipe()
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:tooling', '--', ...args])
    const plan = invoke('--plan')
    requireSuccess(plan)
    assert.deepEqual(
      JSON.parse(plan.stdout).toolingShards,
      [1, 2, 3, 4].map((index) => ({ index, count: 4, id: `tooling-${index}` })),
    )
    // The same recipe uses three shards in Kit mode and refuses Product shard specifications.
    const zonesPath = join(fixture, 'config/kit/zero-edit-zones.json')
    const zones = readFileSync(zonesPath, 'utf8')
    const kitZones = JSON.parse(zones)
    kitZones.kit_origin_allowlist.push(env.GITHUB_REPOSITORY)
    writeFileSync(zonesPath, JSON.stringify(kitZones))
    const inheritance = join(fixture, 'config/product/inheritance.json')
    const marker = readFileSync(inheritance, 'utf8')
    rmSync(inheritance)
    const kitPlan = invoke('--plan')
    requireSuccess(kitPlan)
    assert.deepEqual(
      JSON.parse(kitPlan.stdout).toolingShards,
      [1, 2, 3].map((index) => ({ index, count: 3, id: `tooling-${index}` })),
    )
    assert.notEqual(
      invoke('--ci-tooling-shard', '1/4', '--receipt', join(fixture, 'tooling-1.json')).status,
      0,
    )
    const kitReceipts = join(fixture, 'kit-receipts')
    mkdirSync(kitReceipts)
    for (const index of [1, 2, 3]) {
      const folder = join(kitReceipts, `tooling-12345-1-${index}`)
      mkdirSync(folder)
      requireSuccess(
        invoke(
          '--ci-tooling-shard',
          `${index}/3`,
          '--receipt',
          join(folder, `tooling-${index}.json`),
        ),
      )
    }
    requireSuccess(invoke('--ci-tooling-join', kitReceipts, '--producers-result', 'success'))
    rmSync(kitReceipts, { recursive: true })
    writeFileSync(zonesPath, zones)
    writeFileSync(inheritance, marker)
    const directory = join(fixture, 'receipts')
    mkdirSync(directory)
    const runShard = (index: number) => {
      const folder = join(directory, `tooling-12345-1-${index}`)
      mkdirSync(folder)
      const path = join(folder, `tooling-${index}.json`)
      requireSuccess(invoke('--ci-tooling-shard', `${index}/4`, '--receipt', path))
      return path
    }
    const paths = [1, 2, 3, 4].map(runShard)
    const receipts = paths.map((path) => JSON.parse(readFileSync(path, 'utf8')))
    // Unmeasured tasks weigh the same, so they are dealt out in recipe order.
    assert.deepEqual(
      receipts.map((receipt) => receipt.tasks),
      [0, 1, 2, 3].map((index) => tasks.filter((_, offset) => offset % 4 === index)),
    )
    assert.equal(new Set(receipts.flatMap((receipt) => receipt.tasks)).size, 33)
    const joinReceipts = (status = 'success') =>
      invoke('--ci-tooling-join', directory, '--producers-result', status)
    requireSuccess(joinReceipts())
    assert.notEqual(joinReceipts('failure').status, 0)
    for (const bad of ['0/4', '5/4', '1/3', '01/4', '1/2', '']) {
      assert.notEqual(
        invoke('--ci-tooling-shard', bad, '--receipt', join(fixture, 'tooling-1.json')).status,
        0,
      )
    }
    assert.notEqual(
      command(fixture, env, process.execPath, [
        'run',
        'validate:full',
        '--',
        '--ci-tooling-shard',
        '1/4',
        '--receipt',
        join(fixture, 'tooling-1.json'),
      ]).status,
      0,
    )
    assert.notEqual(invoke('--ci-tooling-shard', '1/4', '--receipt', paths[0]).status, 0)
    const original = readFileSync(paths[0], 'utf8')
    const { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash } = receipts[0]
    const identity = { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash }
    const joinDirect = () => joinTooling(directory, 'success', tasks, identity, 4)
    joinDirect()
    for (const mutation of [
      { checkoutSha: '0'.repeat(40) },
      { repository: 'other/repo' },
      { runId: '999' },
      { runAttempt: '2' },
      { recipeHash: 'wrong' },
      { runnerHash: 'wrong' },
      { complete: false },
      { index: 2 },
      { count: 2 },
      { results: [] },
      {
        results: receipts[0].results.map((result: { task: string; exitCode: number }, i: number) =>
          i ? result : { ...result, exitCode: 1 },
        ),
      },
      { tasks: [...receipts[0].tasks].reverse() },
    ]) {
      writeFileSync(paths[0], JSON.stringify({ ...receipts[0], ...mutation }))
      assert.throws(joinDirect, /./, JSON.stringify(mutation))
    }
    writeFileSync(paths[0], original)
    const extra = join(directory, 'extra')
    mkdirSync(extra)
    assert.throws(joinDirect)
    rmSync(extra, { recursive: true })
    const duplicate = join(directory, 'tooling-12345-1-1', 'duplicate.json')
    copyFileSync(paths[0], duplicate)
    assert.throws(joinDirect)
    rmSync(duplicate)
    rmSync(paths[0])
    assert.throws(joinDirect)
    // Which task ran beside the failing one depends on timing; toolingShardOverlap pins the results.
    env.ROOT_FIXTURE_FAIL = tasks[4]
    assert.notEqual(invoke('--ci-tooling-shard', '1/4', '--receipt', paths[0]).status, 0)
    assert.equal(JSON.parse(readFileSync(paths[0], 'utf8')).complete, false)
    assert.throws(joinDirect)
    delete env.ROOT_FIXTURE_FAIL
    rmSync(paths[0])
    tasks.push('tooling:new')
    manifest.scripts['tooling:new'] = 'bun run task.ts tooling:new'
    setRecipe()
    const newPlan = invoke('--plan')
    requireSuccess(newPlan)
    assert.deepEqual(JSON.parse(newPlan.stdout).tasks, tasks)
    const newPath = join(fixture, 'tooling-2.json')
    requireSuccess(invoke('--ci-tooling-shard', '2/4', '--receipt', newPath))
    assert.equal(JSON.parse(readFileSync(newPath, 'utf8')).tasks.at(-1), 'tooling:new')
    tasks.splice(1)
    setRecipe()
    assert.notEqual(invoke('--plan').status, 0, 'empty shards refused')
  })
}

/** Gives the fixture `count` tooling tasks, each run by the fixture task; returns their names. */
function toolingTasks(fixture: string, count: number) {
  const manifestPath = join(fixture, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const tasks = Array.from({ length: count }, (_, i) => `tooling:task${i}`)
  for (const task of tasks) manifest.scripts[task] = `bun run task.ts ${task}`
  manifest.scripts['validate:tooling'] = `${rootGateLaunch} ${tasks.join(' ')}`
  writeFileSync(manifestPath, JSON.stringify(manifest))
  return tasks
}

function toolingShardOverlap() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    // Unmeasured tasks weigh the same, so the first shard takes every fourth task.
    const tasks = toolingTasks(fixture, 16)
    const [first, second, third, fourth] = tasks.filter((_, offset) => offset % 4 === 0)
    const effects = join(fixture, 'effects.txt')
    const receipt = join(fixture, 'tooling-1.json')
    const output = join(fixture, 'gate.out')
    // The gate prints to a file, so a fixture task can wait for what the gate has printed.
    const runShard = () => {
      for (const stale of [effects, receipt]) rmSync(stale, { force: true })
      const stdout = openSync(output, 'w')
      try {
        const args = ['run', 'validate:tooling', '--', '--ci-tooling-shard', '1/4']
        return spawnSync(process.execPath, [...args, '--receipt', receipt], {
          cwd: fixture,
          env,
          stdio: ['ignore', stdout, 'pipe'],
          encoding: 'utf8',
        })
      } finally {
        closeSync(stdout)
      }
    }

    // The first two tasks are open together: the second waits for the first to start, and the
    // first ends only after the third has started, which takes the second one ending.
    env.ROOT_FIXTURE_PROGRESS = '1'
    env.ROOT_FIXTURE_HOLD = '150'
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({
      [first]: ['effects.txt', `${third}\n`],
      [second]: ['effects.txt', `${first}\n`],
    })
    const passed = runShard()
    assert.equal(passed.status, 0, passed.stderr)
    assert.equal(mostAtOnce(readFileSync(effects, 'utf8')), 2, 'two tasks at a time, never three')
    const shard = [first, second, third, fourth]
    const complete = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.equal(complete.complete, true)
    assert.deepEqual(
      complete.results,
      shard.map((task) => ({ task, exitCode: 0 })),
      'results keep the order of the shard although the second task ended first',
    )
    assertBlocks(readFileSync(output, 'utf8'), shard)
    assertTimings(
      readFileSync(output, 'utf8'),
      shard.map((task) => ({ task, status: 'passed', exitCode: 0 })),
    )

    // The first task fails while the second runs: the second ends only once the gate has printed
    // the failed record, so the gate knows of the failure before a slot frees.
    delete env.ROOT_FIXTURE_HOLD
    env.ROOT_FIXTURE_FAIL = first
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({ [second]: ['gate.out', `"task":"${first}"`] })
    const failed = runShard()
    assert.equal(failed.status, 17, failed.stderr)
    const partial = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.equal(partial.complete, false)
    assert.deepEqual(
      partial.results,
      [
        { task: first, exitCode: 17 },
        { task: second, exitCode: 0 },
      ],
      'the running task is awaited and recorded',
    )
    assert.deepEqual(
      readFileSync(effects, 'utf8').trimEnd().split('\n').sort(),
      [first, second],
      'no task starts after a failure',
    )
    assertTimings(readFileSync(output, 'utf8'), [
      { task: first, status: 'failed', exitCode: 17 },
      { task: second, status: 'passed', exitCode: 0 },
    ])

    // A later task fails after a slot was refilled: the first task has ended, and the third runs
    // beside the second until the gate has printed the failed record. No fourth task starts.
    env.ROOT_FIXTURE_FAIL = second
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({
      [second]: ['effects.txt', `${third}\n`],
      [third]: ['gate.out', `"task":"${second}"`],
    })
    const later = runShard()
    assert.equal(later.status, 17, later.stderr)
    const refilled = JSON.parse(readFileSync(receipt, 'utf8'))
    assert.equal(refilled.complete, false)
    assert.deepEqual(
      refilled.results,
      [
        { task: first, exitCode: 0 },
        { task: second, exitCode: 17 },
        { task: third, exitCode: 0 },
      ],
      'a failure of a later task is recorded with the tasks around it',
    )
    assert.deepEqual(
      readFileSync(effects, 'utf8').trimEnd().split('\n').sort(),
      [first, second, third],
      'no task starts after a later task failed',
    )
    assertTimings(readFileSync(output, 'utf8'), [
      { task: first, status: 'passed', exitCode: 0 },
      { task: second, status: 'failed', exitCode: 17 },
      { task: third, status: 'passed', exitCode: 0 },
    ])
  })
}

/**
 * A local run of the lane takes four tasks at a time, in recipe order, and starts none after a
 * failure. Four is what `docs/kit/testing.md` promises: the fixture is built on that number, not on
 * the constant of the runner, so a runner that takes another number fails here.
 */
function toolingLocal() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const atOnce = 4
    const tasks = toolingTasks(fixture, atOnce + 2)
    const batch = tasks.slice(0, atOnce)
    const [first, ...beside] = batch
    const next = tasks[atOnce]
    const effects = join(fixture, 'effects.txt')
    const output = join(fixture, 'gate.out')
    // The gate prints to a file, so a fixture task can wait for what the gate has printed.
    const runLane = () => {
      rmSync(effects, { force: true })
      const stdout = openSync(output, 'w')
      try {
        return spawnSync(process.execPath, ['run', 'validate:tooling'], {
          cwd: fixture,
          env,
          stdio: ['ignore', stdout, 'pipe'],
          encoding: 'utf8',
        })
      } finally {
        closeSync(stdout)
      }
    }

    // The tasks of the first batch are open together: none ends before all of them have started,
    // and the first one stays until the next task has started, which takes another one ending.
    // That next task stays until the batch has started, so one task too many would show.
    env.ROOT_FIXTURE_PROGRESS = '1'
    env.ROOT_FIXTURE_HOLD = '150'
    const started = batch.map((task) => `${task}\n`)
    env.ROOT_FIXTURE_AWAIT = JSON.stringify({
      ...Object.fromEntries(batch.map((task) => [task, ['effects.txt', ...started]])),
      [first]: ['effects.txt', ...started, `${next}\n`],
      [next]: ['effects.txt', ...started],
    })
    const passed = runLane()
    assert.equal(passed.status, 0, passed.stderr)
    assert.equal(
      mostAtOnce(readFileSync(effects, 'utf8')),
      atOnce,
      'four tasks at a time, never one more',
    )
    const log = readFileSync(output, 'utf8')
    const verdict = 'root-gate: full Root passed\n'
    assert.ok(log.endsWith(verdict), log)
    assertBlocks(log.slice(0, -verdict.length), tasks)
    assertTimings(
      log,
      tasks.map((task) => ({ task, status: 'passed', exitCode: 0 })),
    )

    // The first task fails while the rest of its batch runs: they end only once the gate has
    // printed the failed record, so the gate knows of the failure before a slot frees.
    delete env.ROOT_FIXTURE_HOLD
    env.ROOT_FIXTURE_FAIL = first
    env.ROOT_FIXTURE_AWAIT = JSON.stringify(
      Object.fromEntries(beside.map((task) => [task, ['gate.out', `"task":"${first}"`]])),
    )
    const failed = runLane()
    assert.equal(failed.status, 17, failed.stderr)
    assert.deepEqual(
      readFileSync(effects, 'utf8').trimEnd().split('\n').sort(),
      [...batch].sort(),
      'no task starts after a failure',
    )
    assertTimings(readFileSync(output, 'utf8'), [
      { task: first, status: 'failed', exitCode: 17 },
      ...beside.map((task) => ({ task, status: 'passed' as const, exitCode: 0 })),
    ])
  })
}

// A task for the tests that call the runner itself. Once `second` runs, `first` makes read-only
// what TMPDIR holds, the folder of the capture files; `second` ends 300 ms after `first`. A task
// that waits in vain exits 98 after 30 s.
const runnerTask = `import { appendFileSync, chmodSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const task = process.argv[2]
const tmp = process.env.TMPDIR
const deadline = Date.now() + 30000
const until = (file) => {
  while (!existsSync(file)) {
    if (Date.now() > deadline) process.exit(98)
    Bun.sleepSync(5)
  }
}
if (task === 'first') {
  until('second.started')
  for (const name of readdirSync(tmp)) chmodSync(join(tmp, name), 0o500)
  writeFileSync('first.done', '')
}
if (task === 'second') {
  writeFileSync('second.started', '')
  until('first.done')
  Bun.sleepSync(300)
  appendFileSync('effects.txt', 'end:second\\n')
}
`

/**
 * Calls the runner in a process of its own, `before` first, over tasks of `root` run by
 * `runnerTask`. That process catches the error as the gate does, so a run that leaves something
 * alive ends as a timeout here. It then tells which task ends the run had waited for, and how
 * many capture files it still holds open, where the system can tell.
 */
function runTogetherIn(folder: string, tasks: string[], limit: number, before = '', root = folder) {
  writeFileSync(join(folder, 'task.ts'), runnerTask)
  const scripts = Object.fromEntries(tasks.map((task) => [task, `bun run task.ts ${task}`]))
  writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts }))
  mkdirSync(join(folder, 'config/kit'), { recursive: true })
  copyFileSync(
    join(kitScripts, '../../config/kit/bunfig.gates.toml'),
    join(folder, 'config/kit/bunfig.gates.toml'),
  )
  const script = `import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { runTogether } from ${JSON.stringify(join(kitScripts, 'root-gate-tasks.ts'))}
${before}
try {
  await runTogether(${JSON.stringify(root)}, ${JSON.stringify(tasks)}, ${limit})
  console.error('resolved')
} catch (error) {
  console.error(String(error))
  process.exitCode = 1
}
console.error('waited for ' + (existsSync('effects.txt') ? readFileSync('effects.txt', 'utf8') : ''))
const held = (existsSync('/proc/self/fd') ? readdirSync('/proc/self/fd') : []).filter((fd) => {
  try {
    return readlinkSync('/proc/self/fd/' + fd).includes('root-gate-output-')
  } catch {
    return false
  }
})
console.error('capture files held: ' + held.length)
`
  return spawnSync(process.execPath, ['-e', script], {
    cwd: folder,
    env: { ...process.env, TMPDIR: join(folder, 'tmp') },
    encoding: 'utf8',
    timeout: 30_000,
  })
}

function toolingRunFaults() {
  // Root opens a file whatever its folder allows, so these faults cannot be made for it.
  if (process.getuid?.() === 0) return
  const scratch = (exercise: (folder: string, tmp: string) => void) => {
    const folder = mkdtempSync(join(tmpdir(), 'root-gate-runner-'))
    const tmp = join(folder, 'tmp')
    mkdirSync(tmp)
    try {
      exercise(folder, tmp)
    } finally {
      for (const name of readdirSync(tmp)) chmodSync(join(tmp, name), 0o700)
      rmSync(folder, { recursive: true, force: true })
    }
  }

  // No task can be given its file: under this umask the folder of the capture files is created
  // read-only. The run ends on its own, with the error, and leaves nothing behind.
  scratch((folder, tmp) => {
    const run = runTogetherIn(folder, ['one', 'two'], 2, 'process.umask(0o277)')
    assert.equal(run.signal, null, 'the run ends on its own')
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /EACCES/)
    assert.deepEqual(readdirSync(tmp), [], 'the capture folder is removed')
  })

  // The third task cannot be given its file while the second still runs, and the capture folder
  // cannot be removed either: the first task made it read-only. The run waits for the second
  // task, then ends with the first of the two errors.
  scratch((folder) => {
    const run = runTogetherIn(folder, ['first', 'second', 'third'], 2)
    assert.equal(run.signal, null, 'the run ends on its own')
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /EACCES[^\n]*open/)
    assert.match(run.stderr, /^waited for end:second$/m, 'the running task is awaited')
  })

  // stdout refuses one write and takes the next ones: the run still rejects.
  scratch((folder) => {
    const refuseOnce = `const write = process.stdout.write.bind(process.stdout)
let writes = 0
process.stdout.write = (data, done) => {
  writes += 1
  if (writes > 1) return write(data, done)
  done(new Error('refused once'))
  return true
}`
    const run = runTogetherIn(folder, ['one'], 1, refuseOnce)
    assert.equal(run.signal, null, 'the run ends on its own')
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /refused once/)
  })

  // The folder of the tasks is missing, so none can be started: the run rejects with that error.
  scratch((folder) => {
    const run = runTogetherIn(folder, ['one', 'two'], 2, '', join(folder, 'missing'))
    assert.equal(run.signal, null, 'the run ends on its own')
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /ENOENT/)
  })

  // A task name with a NUL byte is refused before any process starts, its capture file already
  // open: the run gives that file up with the others.
  scratch((folder) => {
    const run = runTogetherIn(folder, ['one', 'bad\0name'], 2)
    assert.equal(run.status, 1, run.stderr)
    assert.match(run.stderr, /ERR_INVALID_ARG_VALUE/)
    assert.match(run.stderr, /^capture files held: 0$/m)
  })
}

function toolingLogRefused() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    toolingTasks(fixture, 8)
    const receipt = join(fixture, 'tooling-1.json')
    const effects = join(fixture, 'effects.txt')
    const shard = '"$0" run validate:tooling -- --ci-tooling-shard 1/4 --receipt "$1"'
    const refused = (reader: string) => {
      rmSync(effects, { force: true })
      const run = spawnSync(
        'bash',
        ['-c', `set -o pipefail; ${shard} | { ${reader}; }`, process.execPath, receipt],
        { cwd: fixture, env, encoding: 'utf8', timeout: 60_000 },
      )
      assert.equal(run.signal, null, run.stderr)
      assert.notEqual(run.status, 0, 'a log that stdout refused fails the shard')
      assert.equal(existsSync(receipt), false, 'and leaves no receipt')
      return readFileSync(effects, 'utf8')
    }

    // The reader goes away while the two tasks of the shard run: the shard still waits for them.
    env.ROOT_FIXTURE_HOLD = '400'
    const awaited = refused('head -c 1 > /dev/null')
    assert.equal(awaited.match(/^end:/gm)?.length, 2, awaited)

    // Each of the two tasks prints more than a pipe holds and the reader takes nothing, so the
    // log is still on its way when both have ended. The reader then goes away.
    env.ROOT_FIXTURE_NOISE = String(1 << 20)
    env.ROOT_FIXTURE_HOLD = '1'
    refused(
      `until [ "$(grep -c '^end:' effects.txt 2>/dev/null)" = 2 ]; do sleep 0.05; done; sleep 0.3`,
    )
  })
}

function toolingDurations() {
  // Duration keeps heavy tasks apart even when the recipe interleaves them with light tasks.
  // A shard lists its longest task first, whatever the recipe order.
  const recipe = ['light:1', 'heavy:1', 'heavy:2', 'light:2', 'heavy:3', 'light:3']
  const seconds = new Map([
    ['heavy:1', 100],
    ['heavy:2', 90],
    ['heavy:3', 80],
    ['light:1', 1],
    ['light:2', 1],
    ['light:3', 1],
  ])
  assert.deepEqual(toolingShardTasks(recipe, seconds), [
    ['heavy:1'],
    ['heavy:2'],
    ['heavy:3'],
    ['light:1', 'light:2', 'light:3'],
  ])

  // Wide tasks are dealt first and spread over shards before the remaining tasks.
  const wide = new Set(['wide:1', 'wide:2', 'wide:3', 'wide:4', 'wide:5'])
  const wideSeconds = new Map([
    ['long:1', 100],
    ['long:2', 90],
    ['long:3', 60],
    ['wide:1', 40],
    ['wide:2', 40],
    ['wide:3', 40],
    ['mid:1', 30],
    ['wide:4', 20],
    ['wide:5', 10],
    ['short:1', 5],
  ])
  assert.deepEqual(
    toolingShardTasks(['long:1', 'long:2', 'wide:1', 'wide:2', 'wide:3'], wideSeconds, wide),
    [['long:2', 'wide:1'], ['wide:2'], ['wide:3'], ['long:1']],
  )
  // Four wide tasks occupy separate shards, with each shard's longest other task first.
  assert.deepEqual(
    toolingShardTasks(
      ['short:1', 'wide:4', 'mid:1', 'wide:1', 'long:1', 'wide:2', 'long:3', 'long:2', 'wide:3'],
      wideSeconds,
      wide,
    ),
    [
      ['long:2', 'wide:1'],
      ['long:3', 'wide:2'],
      ['mid:1', 'wide:3', 'short:1'],
      ['long:1', 'wide:4'],
    ],
  )
  // With five wide tasks, the fifth shares a shard and follows its first wide task.
  assert.deepEqual(
    toolingShardTasks(
      [
        'short:1',
        'wide:4',
        'mid:1',
        'wide:1',
        'long:1',
        'wide:2',
        'long:3',
        'long:2',
        'wide:3',
        'wide:5',
      ],
      wideSeconds,
      wide,
    ),
    [
      ['long:2', 'wide:1'],
      ['long:3', 'wide:2'],
      ['mid:1', 'wide:3', 'short:1'],
      ['long:1', 'wide:4', 'wide:5'],
    ],
  )

  // A shard starts its tasks in the order listed, each as soon as one of its `together` slots is
  // free. Its estimated wall time is when the last slot frees: never less than the sum over
  // `together` or its longest task, and more when the tasks do not split evenly over the slots.
  assert.equal(shardWallSeconds(['long:1', 'short:1'], wideSeconds), 100)
  assert.equal(shardWallSeconds(['long:1', 'long:2', 'long:3'], wideSeconds), 150)

  // The three-shard Kit recipe has a weight for every task. With two running at a time,
  // the estimated wall time of its slowest shard and the job's own steps (checkout, install:
  // median 15 s, at most 88 s over the runs measured for go-silex/unkillable-kit#586) stay within five minutes:
  // 210 + 88 <= 300. The job timeout is eight minutes because Product-mode shards run longer
  // (go-silex/unkillable-kit#581).
  const manifest = JSON.parse(readFileSync(join(kitScripts, '../../package.json'), 'utf8'))
  const tasks = recipeTasks(manifest.scripts['validate:tooling'])
  assert.deepEqual(
    [...toolingSeconds.keys()].sort(),
    [...tasks].sort(),
    'root-gate-tooling.ts must hold one measured duration per validate:tooling task',
  )
  assert.deepEqual(
    [...wideTasks].filter((task) => !tasks.includes(task)),
    [],
    'root-gate-tooling.ts names a wide task that validate:tooling does not run',
  )
  const walls = toolingShardTasks(tasks, toolingSeconds, wideTasks, 3).map((shard) =>
    shardWallSeconds(shard, toolingSeconds),
  )
  assert.ok(Math.max(...walls) <= 210, `estimated tooling shard wall times exceed 210 s: ${walls}`)
  const compatWalls = toolingShardTasks(
    [...productCompatToolingTasks],
    toolingSeconds,
    wideTasks,
    toolingShardCount('product', 'product-compat'),
  ).map((shard) => shardWallSeconds(shard, toolingSeconds))
  assert.ok(
    Math.max(...compatWalls) <= 120,
    `estimated product-compat tooling shard wall times exceed 120 s: ${compatWalls}`,
  )
}

function shardWallSeconds(shard: string[], seconds: ReadonlyMap<string, number>) {
  const slots = Array<number>(together).fill(0)
  for (const task of shard) {
    const free = slots.indexOf(Math.min(...slots))
    slots[free] += seconds.get(task) ?? 0
  }
  return Math.max(...slots)
}

function coveragePlan() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const listing = join(fixture, 'listing.txt')
    writeFileSync(
      join(fixture, 'scripts/kit/test-coverage.ts'),
      [
        `import { readFileSync } from 'node:fs'`,
        `if (process.env.COVERAGE_LIST_PARTS === '1') console.log('apps/example-api 2')`,
        `else if (process.env.COVERAGE_ONLY) console.log(process.env.COVERAGE_ONLY)`,
        `else if (process.env.COVERAGE_CHANGED_BASE || process.env.COVERAGE_LIST_KIT === '1') console.log('apps/truncated')`,
        `else process.stdout.write(readFileSync('listing.txt'))`,
        '',
      ].join('\n'),
    )
    const invoke = () =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', '--coverage-plan'])
    const plan = (inventory: string[]) => {
      writeFileSync(listing, ['apps/example-api', ...inventory, ''].join('\n'))
      const result = invoke()
      requireSuccess(result)
      return JSON.parse(result.stdout) as { id: string; workspaces: string[] }[]
    }
    const inventory = ['apps/shared', ...Array.from({ length: 11 }, (_, i) => `packages/kit-${i}`)]
    const expected = [0, 1].map((bin) => ({
      id: `coverage-${bin + 1}`,
      workspaces: inventory.filter((_, index) => index % 2 === bin),
    }))
    const actual = plan(inventory)
    assert.deepEqual(actual, expected, 'Kit Apps and Packages share bins in bar order')
    assert.deepEqual(plan(inventory), actual, 'identical inventory produces an identical plan')
    const planned = actual.flatMap((group) => group.workspaces)
    assert.deepEqual(
      [...planned].sort(),
      [...inventory].sort(),
      'every listed workspace occurs once',
    )
    assert.equal(new Set(planned).size, inventory.length)
    assert.equal(existsSync(join(fixture, 'effects.txt')), false, 'planning must not execute tasks')

    assert.deepEqual(plan([]), [], 'a partitioned App alone produces no ordinary group')
    // Unknown Kit workspaces weigh 10 s; nine fit exactly, but the tenth needs another VM.
    const ninetySeconds = inventory.slice(0, 9)
    assert.deepEqual(plan(ninetySeconds), [{ id: 'coverage-1', workspaces: ninetySeconds }])
    assert.deepEqual(
      plan(inventory.slice(0, 10)),
      expected.map(({ id, workspaces }) => ({ id, workspaces: workspaces.slice(0, 5) })),
    )

    for (const [flag, value] of [
      ['COVERAGE_ONLY', 'apps/shared'],
      ['COVERAGE_CHANGED_BASE', 'HEAD'],
      ['COVERAGE_LIST_KIT', '1'],
      ['COVERAGE_LIST_ONLY', '1'],
    ]) {
      env[flag] = value
      assert.deepEqual(plan(inventory), expected, `${flag} must not narrow the plan`)
      delete env[flag]
    }

    for (const [label, output] of [
      ['empty', ''],
      ['blank line', 'packages/shared\n\napps/shared\n'],
      ['malformed namespace', 'other/shared\n'],
      ['malformed path', 'packages/../escape\n'],
      ['duplicate', 'packages/shared\napps/shared\npackages/shared\n'],
    ]) {
      writeFileSync(listing, output)
      const result = invoke()
      assert.ok(
        result.status !== null && result.status !== 0,
        `${label} listing accepted\n${result.stdout}\n${result.stderr}`,
      )
    }
    assert.equal(existsSync(join(fixture, 'effects.txt')), false)
  })
}

type FixtureReceipt = {
  tasks: string[]
  results: { task: string; exitCode: number | string }[]
  complete: boolean | string
  group: string
}

function joinAdmission() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    declareFixturePartition(fixture)
    const dir = join(fixture, 'receipts')
    mkdirSync(dir)
    const corePath = join(dir, 'root-core.json')
    const coveragePath = join(dir, 'root-coverage-apps__example-api.json')
    const root = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    requireSuccess(root('--ci-group', 'core', '--receipt', corePath))
    requireSuccess(root('--ci-group', 'coverage', '--receipt', join(dir, 'root-coverage.json')))
    convertFixtureCoverage(dir)
    assert.equal(
      readFileSync(join(fixture, 'effects.txt'), 'utf8'),
      'core:first\ncore:last\ncore:tail\ntest:coverage\n',
    )
    const originalCore = readFileSync(corePath, 'utf8')
    const originalCoverage = readFileSync(coveragePath, 'utf8')
    const { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash } =
      JSON.parse(originalCore)
    const identity = { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash }
    const selected = {
      workspaces: ['apps/example-api'],
      partitions: new Map([['apps/example-api', 2]]),
      pr: false,
    }
    const directJoin = () => {
      const entries = readdirSync(dir).filter((entry) => !entry.startsWith('.'))
      const shards = entries.filter((entry) => /^root-coverage-.+\.json$/.test(entry))
      joinShards(
        dir,
        entries,
        shards,
        ['core:first', 'test:coverage', 'core:last', 'core:tail'],
        identity,
        selected,
      )
    }
    directJoin()
    const restore = () => {
      writeFileSync(corePath, originalCore)
      writeFileSync(coveragePath, originalCoverage)
    }
    const joinResult = (status = 'success') => root(...joinArgs(dir, status))
    const refused = (label: string, status = 'success') => {
      const result = joinResult(status)
      assert.ok(
        result.status !== null && result.status !== 0,
        `${label} accepted\n${result.stdout}\n${result.stderr}`,
      )
    }
    requireSuccess(joinResult())
    for (const value of ['null', '[]', '1']) {
      writeFileSync(coveragePath, value)
      const result = joinResult()
      assert.equal(result.status, 1)
      assert.match(result.stderr, /malformed coverage shard/)
    }
    rmSync(coveragePath)
    mkdirSync(coveragePath)
    const directory = joinResult()
    assert.equal(directory.status, 1)
    assert.match(directory.stderr, /coverage shard must be a regular file/)
    rmSync(coveragePath, { recursive: true })
    restore()
    const hostile = join(dir, 'root-coverage-::error::injected.json')
    rmSync(coveragePath)
    writeFileSync(hostile, 'null')
    const malformed = joinResult()
    assert.equal(malformed.status, 1)
    assert.match(malformed.stderr, /malformed coverage shard/)
    assert.doesNotMatch(malformed.stderr, /::/)
    rmSync(hostile)
    symlinkSync('missing::target', hostile)
    const dangling = joinResult()
    assert.equal(dangling.status, 1)
    assert.match(dangling.stderr, /coverage shard must be a regular file/)
    assert.doesNotMatch(dangling.stderr, /::/)
    rmSync(hostile)
    restore()
    for (const status of ['failure', 'cancelled', 'skipped']) refused(`producer ${status}`, status)
    for (const [field, value] of Object.entries({
      repository: 'foreign/repository',
      checkoutSha: 'f'.repeat(40),
      runId: '99999',
      runAttempt: '9',
      recipeHash: 'f'.repeat(64),
      runnerHash: 'f'.repeat(64),
    })) {
      const core = JSON.parse(originalCore)
      const coverage = JSON.parse(originalCoverage)
      core[field] = value
      coverage[field] = value
      writeFileSync(corePath, JSON.stringify(core))
      writeFileSync(coveragePath, JSON.stringify(coverage))
      assert.throws(directJoin, /./, `same foreign ${field}`)
      restore()
    }
    const defects: [string, (receipt: FixtureReceipt) => void][] = [
      [
        'missing task',
        (r) => {
          r.tasks.pop()
        },
      ],
      [
        'duplicate task',
        (r) => {
          r.tasks[2] = r.tasks[1]
        },
      ],
      [
        'reordered tail tasks',
        (r) => {
          ;[r.tasks[1], r.tasks[2]] = [r.tasks[2], r.tasks[1]]
        },
      ],
      [
        'missing result',
        (r) => {
          r.results.pop()
        },
      ],
      [
        'reordered results',
        (r) => {
          ;[r.results[1], r.results[2]] = [r.results[2], r.results[1]]
        },
      ],
      [
        'nonzero result',
        (r) => {
          r.results[0].exitCode = 1
        },
      ],
      [
        'string zero result',
        (r) => {
          r.results[0].exitCode = '0'
        },
      ],
      [
        'incomplete receipt',
        (r) => {
          r.complete = false
        },
      ],
      [
        'non-boolean complete',
        (r) => {
          r.complete = 'true'
        },
      ],
      [
        'duplicate group',
        (r) => {
          r.group = 'coverage'
        },
      ],
    ]
    for (const [label, mutate] of defects) {
      const core: FixtureReceipt = JSON.parse(originalCore)
      mutate(core)
      writeFileSync(corePath, JSON.stringify(core))
      assert.throws(directJoin, /./, label)
      restore()
    }
    writeFileSync(join(dir, 'extra.json'), '{}')
    assert.throws(directJoin, /./, 'extra receipt')
    rmSync(join(dir, 'extra.json'))
    writeFileSync(corePath, '{')
    assert.throws(directJoin, /./, 'malformed receipt')
    rmSync(corePath)
    const target = join(fixture, 'linked-core.json')
    writeFileSync(target, originalCore)
    symlinkSync(target, corePath)
    assert.throws(directJoin, /./, 'symlink receipt')
    rmSync(corePath)
    restore()
    requireSuccess(joinResult())
  })
}

function outerProofJoin() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const roster = readKitRoster(fixture)
    const git = (...args: string[]) => command(fixture, env, 'git', args)
    for (const app of roster.apps) {
      writeFileSync(
        join(fixture, 'apps', app, 'package.json'),
        JSON.stringify({ name: `@kit/${app}` }),
      )
    }
    requireSuccess(git('add', '--', 'apps'))
    requireSuccess(git('commit', '-q', '-m', 'name the Kit App fixtures'))
    const inherited = git('rev-parse', 'HEAD')
    requireSuccess(inherited)
    declareOmission(fixture, inherited.stdout.trim(), roster.apps)
    const manifestPath = join(fixture, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.workspaces = ['apps/*', 'packages/*']
    writeFileSync(manifestPath, JSON.stringify(manifest))
    mkdirSync(join(fixture, 'apps/product-alerts'), { recursive: true })
    writeFileSync(
      join(fixture, 'apps/product-alerts/package.json'),
      JSON.stringify({ scripts: { typecheck: 'true', 'test:coverage': 'true' } }),
    )
    writeFileSync(
      join(fixture, 'config/product/coverage-partitions.txt'),
      'apps/product-alerts 2\n',
    )
    writeFileSync(
      join(fixture, 'scripts/kit/test-coverage.ts'),
      `console.log(process.env.COVERAGE_LIST_PARTS === '1' ? 'apps/product-alerts 2' : 'apps/product-alerts\\npackages/core')\n`,
    )
    requireSuccess(git('add', '--all'))
    requireSuccess(git('commit', '-q', '-m', 'all-omitted product'))
    const sha = git('rev-parse', 'HEAD')
    requireSuccess(sha)
    env.GITHUB_SHA = sha.stdout.trim()
    const dir = join(fixture, 'receipts')
    mkdirSync(dir)
    const invoke = (recipe: string, ...args: string[]) =>
      command(fixture, env, process.execPath, ['run', recipe, '--', ...args])
    const full = (...args: string[]) => invoke('validate:full', ...args)
    const outer = (producer = 'success', parts = 'success') =>
      full('--outer-proof-join', dir, '--producers-result', producer, '--parts-result', parts)
    requireSuccess(full('--ci-group', 'core', '--receipt', join(dir, 'root-core.json')))
    requireSuccess(full('--ci-group', 'coverage', '--receipt', join(dir, 'root-coverage.json')))
    const coveragePath = join(dir, 'root-coverage.json')
    const coverage = JSON.parse(readFileSync(coveragePath, 'utf8'))
    rmSync(coveragePath)
    const partitions = new Map([['apps/product-alerts', 2]])
    const partPath = join(dir, 'root-coverage-apps__product-alerts.json')
    writeFixtureShard(dir, 'apps/product-alerts', coverage, partitions)
    const originalPart = readFileSync(partPath, 'utf8')
    requireSuccess(outer())
    assert.notEqual(full(...joinArgs(dir)).status, 0, 'normal join still requires package coverage')
    assert.notEqual(
      invoke(
        'validate:tooling',
        '--outer-proof-join',
        dir,
        '--producers-result',
        'success',
        '--parts-result',
        'success',
      ).status,
      0,
      'tooling recipe cannot use outer proof join',
    )
    for (const result of ['failure', 'cancelled', 'skipped', 'unknown']) {
      assert.notEqual(outer(result).status, 0)
      assert.notEqual(outer('success', result).status, 0)
    }
    rmSync(partPath)
    assert.notEqual(outer().status, 0, 'missing partition')
    writeFileSync(partPath, originalPart)
    for (const [field, value] of Object.entries({
      checkoutSha: 'f'.repeat(40),
      runId: '99999',
      runAttempt: '9',
      complete: false,
      partition: { count: 3, blobs: Array(3).fill('a'.repeat(64)) },
    })) {
      writeFileSync(partPath, JSON.stringify({ ...JSON.parse(originalPart), [field]: value }))
      assert.notEqual(outer().status, 0, `invalid partition ${field}`)
    }
    writeFileSync(partPath, originalPart)
    writeFixtureShard(dir, 'packages/core', coverage, partitions)
    assert.notEqual(outer().status, 0, 'old package coverage is an extra receipt')
    requireSuccess(full(...joinArgs(dir)))
    rmSync(join(dir, 'root-coverage-packages__core.json'))
    writeFileSync(join(dir, '.extra'), '{}')
    assert.notEqual(outer().status, 0, 'hidden extra receipt')
    rmSync(join(dir, '.extra'))
    writeFileSync(coveragePath, '{}')
    assert.notEqual(outer().status, 0, 'monolithic coverage is an extra receipt')
    rmSync(coveragePath)
    const listingPath = join(fixture, 'scripts/kit/test-coverage.ts')
    const listing = readFileSync(listingPath, 'utf8')
    writeFileSync(
      listingPath,
      `console.log(process.env.COVERAGE_LIST_PARTS === '1' ? '' : 'apps/product-alerts\\npackages/core')\n`,
    )
    assert.notEqual(outer().status, 0, 'unpartitioned Product App is refused')
    writeFileSync(listingPath, listing)
    requireSuccess(outer())
  })

  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    declareFixturePartition(fixture)
    const result = command(fixture, env, process.execPath, [
      'run',
      'validate:full',
      '--',
      '--outer-proof-join',
      fixture,
      '--producers-result',
      'success',
      '--parts-result',
      'success',
    ])
    assert.notEqual(result.status, 0, 'a Product carrying Kit Apps cannot use outer proof join')
  })
}

function emptyPartitionJoin() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    writeFileSync(
      join(fixture, 'scripts/kit/test-coverage.ts'),
      `if (process.env.COVERAGE_LIST_PARTS !== '1') console.log('packages/core')\n`,
    )
    rmSync(join(fixture, 'config/product/inheritance.json'))
    env.GITHUB_REPOSITORY = 'go-silex/unkillable-kit'
    env.GITHUB_REF = 'refs/heads/main'
    const dir = join(fixture, 'receipts')
    mkdirSync(dir)
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const git = (...args: string[]) => {
      const result = command(fixture, env, 'git', args)
      requireSuccess(result)
      return result.stdout.trim()
    }
    const base = env.GITHUB_SHA ?? ''
    const head = git('commit-tree', 'HEAD^{tree}', '-p', base, '-m', 'PR head')
    for (const event of ['push', 'workflow_dispatch', 'pull_request']) {
      env.GITHUB_EVENT_NAME = event
      if (event === 'pull_request') {
        env.GITHUB_SHA = git('commit-tree', 'HEAD^{tree}', '-p', base, '-p', head, '-m', 'PR merge')
        git('update-ref', 'HEAD', env.GITHUB_SHA)
        env.GITHUB_EVENT_PATH = join(fixture, 'event.json')
        writeFileSync(
          env.GITHUB_EVENT_PATH,
          JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }),
        )
      }
      const parts = invoke('--coverage-parts-plan')
      requireSuccess(parts)
      assert.deepEqual(JSON.parse(parts.stdout), [])
      const core = join(dir, 'root-core.json')
      const shard = join(dir, 'root-coverage-packages__core.json')
      requireSuccess(invoke('--ci-group', 'core', '--receipt', core))
      requireSuccess(invoke('--ci-coverage-shard', 'packages/core', '--receipt', shard))
      const joinGate = (partsResult: string) =>
        invoke(...joinArgs(dir, 'success', 'success', partsResult))
      requireSuccess(joinGate('skipped'))
      for (const result of ['failure', 'cancelled']) {
        const joined = joinGate(result)
        assert.notEqual(joined.status, 0)
        assert.match(joined.stderr, /coverage partitions producer did not succeed/)
      }
      rmSync(shard)
      const missing = joinGate('skipped')
      assert.notEqual(missing.status, 0)
      assert.match(missing.stderr, /coverage receipts missing.*packages\/core/)
      rmSync(core)
    }
  })
}

function declaredPartitions() {
  withFixture('bun run task.ts test:coverage', (fixture, env) => {
    const listing = join(fixture, 'scripts/kit/test-coverage.ts')
    const declarations = join(fixture, 'partitions.txt')
    writeFileSync(
      listing,
      `import { readFileSync } from 'node:fs'\nif (process.env.COVERAGE_LIST_PARTS === '1') process.stdout.write(readFileSync('partitions.txt'))\nelse console.log('apps/example-api\\napps/acme-api')\n`,
    )
    writeFileSync(declarations, 'apps/example-api 2\napps/acme-api 2\n')
    const dir = join(fixture, 'receipts')
    mkdirSync(dir)
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    requireSuccess(invoke('--ci-group', 'core', '--receipt', join(dir, 'root-core.json')))
    const original = join(dir, 'root-coverage.json')
    requireSuccess(invoke('--ci-group', 'coverage', '--receipt', original))
    const coverage = JSON.parse(readFileSync(original, 'utf8'))
    rmSync(original)
    const partitions = new Map<string, number>([
      ['apps/example-api', 2],
      ['apps/acme-api', 2],
    ])
    const writeShard = (workspace: string) =>
      writeFixtureShard(dir, workspace, coverage, partitions)
    writeShard('apps/acme-api')
    writeShard('apps/example-api')
    const plan = invoke('--coverage-parts-plan')
    requireSuccess(plan)
    assert.deepEqual(JSON.parse(plan.stdout), [
      { id: 'apps__example-api', workspace: 'apps/example-api', count: 2, indices: [1, 2] },
      { id: 'apps__acme-api', workspace: 'apps/acme-api', count: 2, indices: [1, 2] },
    ])
    const joinGate = () => invoke(...joinArgs(dir))
    requireSuccess(joinGate())
    function assertConsumerPartitions() {
      for (const count of [2, 3, 4]) {
        writeFileSync(declarations, `apps/example-api 2\napps/acme-api ${count}\n`)
        partitions.set('apps/acme-api', count)
        writeShard('apps/acme-api')
        requireSuccess(joinGate())
        partitions.delete('apps/acme-api')
        writeShard('apps/acme-api')
        const missingPartition = joinGate()
        assert.notEqual(missingPartition.status, 0)
        assert.match(missingPartition.stderr, /coverage receipt partition mode mismatch/)
        partitions.set('apps/acme-api', count === 2 ? 3 : 2)
        writeShard('apps/acme-api')
        const wrongCount = joinGate()
        assert.notEqual(wrongCount.status, 0)
        assert.match(wrongCount.stderr, /coverage receipt partition mode mismatch/)
      }
    }
    assertConsumerPartitions()
    partitions.set('apps/acme-api', 2)
    writeShard('apps/acme-api')
    for (const count of [undefined, 3]) {
      writeFileSync(
        declarations,
        `${count === undefined ? '' : `apps/example-api ${count}\n`}apps/acme-api 2\n`,
      )
      if (count === undefined) partitions.delete('apps/example-api')
      else partitions.set('apps/example-api', count)
      writeShard('apps/example-api')
      const updated = invoke('--coverage-parts-plan')
      requireSuccess(updated)
      assert.deepEqual(
        (JSON.parse(updated.stdout) as { workspace: string; count: number }[]).map(
          ({ workspace, count }) => [workspace, count],
        ),
        [...(count === undefined ? [] : [['apps/example-api', count]]), ['apps/acme-api', 2]],
      )
      requireSuccess(joinGate())
    }
  })
}
function weightedPartitionPlanning() {
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']
  const native = [...files].sort((a, b) => {
    const ah = createHash('sha1').update(`/${a}`).digest('hex')
    const bh = createHash('sha1').update(`/${b}`).digest('hex')
    return ah < bh ? -1 : ah > bh ? 1 : 0
  })
  const weights = Object.fromEntries(native.map((file, i) => [file, i < 2 ? 10 : 1]))
  const parts = weightedParts(files, 2, weights)
  const loads = parts.map((part) => part.reduce((total, file) => total + weights[file], 0))
  assert.deepEqual(loads, [11, 11])
  assert.deepEqual([...parts[0], ...parts[1]].sort(), files.sort())
  assert.equal(new Set(parts.flat()).size, files.length)
  assert.deepEqual(weightedParts([...files].reverse(), 2, weights), parts)
  assert.deepEqual(weightedParts([...files, files[0]], 2, weights), parts)
  assert.deepEqual(weightedParts(['known', 'unknown'], 2, { known: DEFAULT_WEIGHT + 1 }), [
    ['known'],
    ['unknown'],
  ])
  assert.equal(weights[native[0]] + weights[native[1]], 20, 'native shard has both heavy files')
}

function partTimeoutMargin() {
  const start = 1_800_000_000
  const warn = (elapsedMs: number, startedAt: string | undefined = `${start}`, timeout = '5') =>
    partMarginWarning(
      { COVERAGE_PART_STARTED_AT: startedAt, COVERAGE_PART_TIMEOUT_MINUTES: timeout },
      start * 1000 + elapsedMs,
      'apps/example-api',
      2,
      3,
    )
  // A five-minute part crosses 75 % of its timeout after 225 whole seconds.
  assert.equal(warn(224_000), undefined)
  assert.equal(warn(225_000), undefined)
  assert.equal(warn(225_999), undefined)
  assert.equal(
    warn(226_000),
    "::warning title=Coverage part timeout margin::apps/example-api coverage part 2/3 ran 226 s since the part job's first step, over the 225 s threshold (75 %25 of its 5-minute timeout). Raise the declared count in config/product/coverage-partitions.txt (up to 8) or recalibrate config/product/coverage-file-weights.json.",
  )
  // The advice never asks for a count the declaration or the discovered files cannot accept.
  const advise = (count: number, files?: number) =>
    partMarginWarning(
      { COVERAGE_PART_STARTED_AT: `${start}`, COVERAGE_PART_TIMEOUT_MINUTES: '5' },
      start * 1000 + 226_000,
      'apps/example-api',
      1,
      count,
      files,
    ) ?? ''
  const atCeiling =
    /already reaches (.+): recalibrate config\/product\/coverage-file-weights\.json, or shorten or split the slowest test files and their setup without removing tests or weakening isolation\.$/
  for (const [count, files, ceiling] of [
    [6, 20, 8],
    [7, 20, 8],
    [7, undefined, 8],
    [4, 6, 6],
  ] as const) {
    assert.match(advise(count, files), new RegExp(`\\(up to ${ceiling}\\) or recalibrate`))
    assert.doesNotMatch(advise(count, files), atCeiling)
  }
  for (const [count, files, reached] of [
    [8, 20, 'the maximum of 8'],
    [8, 8, 'the maximum of 8'],
    [8, undefined, 'the maximum of 8'],
    [4, 4, 'one part per discovered test file (4)'],
  ] as const) {
    assert.equal(advise(count, files).match(atCeiling)?.[1], reached, `${count}/${files}`)
    assert.doesNotMatch(advise(count, files), /Raise the declared count/)
  }
  // A part refused for declaring more parts than files gets no repair advice, only the refusal.
  for (const [count, files] of [
    [7, 6],
    [8, 2],
    [8, 1],
    [2, 1],
    [2, 0],
  ] as const) {
    assert.match(
      advise(count, files),
      new RegExp(
        `Coverage refused this declaration for its discovered test files \\(${files}\\): see the discovery error\\.$`,
      ),
    )
    assert.doesNotMatch(advise(count, files), /Raise|Lower|remove|at most|already reaches/)
  }
  // The threshold follows the timeout the job runs under.
  assert.equal(warn(270_000, undefined, '6'), undefined)
  assert.match(
    warn(271_000, `${start}`, '6') ?? '',
    / ran 271 s since the part job's first step, over the 270 s threshold \(75 %25 of its 6-minute timeout\)\./,
  )
  // No start time, or one that cannot be this live job's, warns of nothing.
  for (const startedAt of [
    '',
    ' ',
    'abc',
    `${start}.5`,
    `-${start}`,
    `0${start}`,
    `${start}\n`,
    `${start + 300}`,
    `${start - 75}`,
  ]) {
    assert.equal(warn(226_000, startedAt), undefined, JSON.stringify(startedAt))
  }
  assert.equal(
    partMarginWarning({}, start * 1000 + 226_000, 'apps/example-api', 2, 3),
    undefined,
    'missing start time',
  )
  for (const timeout of ['', '0', '5.5', 'five', '-5']) {
    assert.equal(warn(226_000, `${start}`, timeout), undefined, JSON.stringify(timeout))
  }
}

// go-silex/unkillable-kit#527: after "Re-run failed jobs", the merge holds only the re-run parts.
function partialRerunRaw() {
  const workspace = 'apps/example-api'
  const vitestVersion = '0.0.0-fixture'
  const base = mkdtempSync(join(tmpdir(), 'kit-partial-rerun-'))
  // The merge reads only the workspace's Vitest version from the tree, which a Product tree that
  // omits the Kit Apps does not install.
  const root = join(base, 'tree')
  mkdirSync(join(root, workspace), { recursive: true })
  writeFileSync(join(root, workspace, 'package.json'), '{}')
  mkdirSync(join(root, 'node_modules/vitest'), { recursive: true })
  writeFileSync(
    join(root, 'node_modules/vitest/package.json'),
    JSON.stringify({ name: 'vitest', version: vitestVersion }),
  )
  const identity = (runAttempt: string) => ({
    repository: 'kit/raw-fixture',
    checkoutSha: 'c'.repeat(40),
    runId: '4242',
    runAttempt,
    recipeHash: 'd'.repeat(64),
    runnerHash: 'e'.repeat(64),
  })
  const name = (attempt: string, index: number) =>
    `coverage-raw-4242-${attempt}-apps__example-api-${index}-of-8`
  // Writes one part's blob and manifest; extra fields replace the manifest's.
  function part(dir: string, attempt: string, index: number, extra = {}) {
    mkdirSync(dir, { recursive: true })
    const blob = join(dir, `blob-${index}-8.json`)
    writeFileSync(blob, JSON.stringify({ part: index }))
    const manifest = {
      version: 1,
      kind: 'coverage-part',
      workspace,
      index,
      count: 8,
      ...identity(attempt),
      vitestVersion,
      blobSha256: createHash('sha256').update(readFileSync(blob)).digest('hex'),
      exitCode: 0,
      complete: true,
      ...extra,
    }
    writeFileSync(join(dir, `part-${index}-8.json`), JSON.stringify(manifest))
  }
  const stage = (raw: string, attempt: string) =>
    stageParts(root, workspace, 8, raw, identity(attempt), mkdtempSync(join(base, 'stage-')))
  const hint =
    /Attempt 2 accepts only its own evidence, never an earlier attempt's, so a rerun of only the failed jobs cannot pass: if it was one, use "Re-run all jobs" on the same SHA/
  function refused(raw: string, attempt: string, refusal: RegExp, partial: boolean, label: string) {
    assert.throws(
      () => stage(raw, attempt),
      (error: Error) => {
        assert.match(error.message, refusal, label)
        if (partial) assert.match(error.message, hint, label)
        else assert.doesNotMatch(error.message, /Re-run all jobs/, label)
        return true
      },
      label,
    )
  }
  try {
    // The reported case: the other parts passed on attempt 1, attempt 2 re-ran part 4 alone, and
    // its single artifact downloads flat. The maximum count of eight parts exercises every index.
    const flat = join(base, 'flat')
    part(flat, '2', 4)
    const mismatch = /^raw artifact inventory mismatch/
    refused(flat, '2', mismatch, true, 'one re-run part, extracted flat')
    const two = join(base, 'two')
    for (const index of [2, 5]) part(join(two, name('2', index)), '2', index)
    refused(two, '2', mismatch, true, 'two re-run parts')
    refused(join(base, 'absent'), '2', mismatch, true, 'no re-run part: no download directory')
    refused(two, '1', mismatch, false, 'a missing part on a first attempt')
    // A complete later attempt merges; an earlier attempt's or an extra part stays refused.
    const full = join(base, 'full')
    for (let index = 1; index <= 8; index++) part(join(full, name('2', index)), '2', index)
    assert.equal(stage(full, '2').length, 8, 'complete later attempt')
    part(join(full, name('1', 3)), '1', 3)
    refused(full, '2', mismatch, false, 'earlier attempt beside a complete one')
    rmSync(join(full, name('1', 3)), { recursive: true })
    for (const [key, value] of [
      ['runAttempt', '1'],
      ['runId', '4241'],
      ['checkoutSha', 'f'.repeat(40)],
    ]) {
      part(join(full, name('2', 3)), '2', 3, { [key]: value })
      refused(full, '2', new RegExp(`^part identity mismatch: ${key}$`), false, `foreign ${key}`)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

const PARTITION_COVERAGE_SCRIPT = `bun ${gateFlags.join(' ')} run scripts/kit/test-coverage.ts`
let cachedKitWorkspaces: string[] | undefined

function listKitWorkspaces(env: NodeJS.ProcessEnv): string[] {
  if (cachedKitWorkspaces) return cachedKitWorkspaces
  const kit = command(
    join(kitScripts, '../..'),
    { ...env, COVERAGE_LIST_KIT: '1' },
    process.execPath,
    [...gateFlags, 'run', join(kitScripts, 'test-coverage.ts')],
  )
  requireSuccess(kit)
  cachedKitWorkspaces = kit.stdout.trim().split('\n')
  return cachedKitWorkspaces
}

function createPartitionSeed(): FixtureTemplate {
  if (partitionSeedTemplate) return partitionSeedTemplate
  const base = createFixtureTemplate(PARTITION_COVERAGE_SCRIPT)
  const dir = mkdtempSync(join(templateParentDir ?? tmpdir(), 'kit-root-gate-part-seed-'))
  try {
    return populatePartitionSeed(dir, base)
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function populatePartitionSeed(dir: string, base: FixtureTemplate): FixtureTemplate {
  cpSync(base.dir, dir, { recursive: true, verbatimSymlinks: true })
  const env = baseFixtureEnv(dir)
  env.GITHUB_SHA = base.sha
  const workspaces = listKitWorkspaces(env)
  const runnerSource = readFileSync(join(kitScripts, 'test-coverage.ts'), 'utf8')
  writeFileSync(
    join(dir, 'scripts/kit/test-coverage.ts'),
    runnerSource.replace(
      /^const COVERAGE_PARTITIONS: readonly string\[\] = \[\]$/m,
      "const COVERAGE_PARTITIONS: readonly string[] = ['apps/example-api 2']",
    ),
  )
  const pkgPath = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'))
  manifest.workspaces = ['apps/*', 'packages/*']
  writeFileSync(pkgPath, JSON.stringify(manifest))
  for (const ws of workspaces) {
    mkdirSync(join(dir, ws), { recursive: true })
    writeFileSync(
      join(dir, ws, 'package.json'),
      JSON.stringify({
        name: ws.replace('/', '-'),
        scripts: { 'test:coverage': 'vitest run --coverage' },
      }),
    )
  }
  linkModules(join(kitScripts, '../../node_modules'), join(dir, 'node_modules'))
  const app = join(dir, 'apps/example-api')
  mkdirSync(join(app, 'src'))
  // ADR-0027 D7: Vitest comes from core; its coverage provider comes from the root install.
  linkModules(join(kitScripts, '../../packages/core/node_modules'), join(app, 'node_modules'))
  writeFileSync(
    join(app, 'vitest.config.ts'),
    `import { defineConfig } from 'vitest/config'\nimport { writeFileSync } from 'node:fs'\nimport { basename } from 'node:path'\nexport default defineConfig({ plugins: [{ name: 'capture-sequencer', configureVitest({ vitest }) { const seq = vitest.getSequencer(); const sort = seq.sort.bind(seq); seq.sort = async (files) => { const result = await sort(files); if (process.env.ORDER_TRACE) writeFileSync(process.env.ORDER_TRACE, seq.constructor.name + '\\n' + result.map((file) => basename(file.moduleId)).join('\\n')); return result } } }], test: { coverage: { provider: 'v8', include: ['src/*.ts'], exclude: ['src/*.test.ts'], reportsDirectory: '../../coverage/example-api', reporter: ['json-summary'], reportOnFailure: true, thresholds: { lines: 90, functions: 90, branches: 90, statements: 90 } }, fileParallelism: false, sequence: { shuffle: { files: true }, seed: 1 } } })\n`,
  )
  for (const name of ['one', 'two', 'three', 'four']) {
    writeFileSync(join(app, `src/${name}.ts`), `export function ${name}() { return '${name}' }\n`)
    writeFileSync(
      join(app, `src/${name}.test.ts`),
      `import { test, expect } from 'vitest'\nimport { ${name} } from './${name}'\ntest('${name}', () => expect(${name}()).toBe('${name}'))\n`,
    )
  }
  partitionSeedTemplate = { dir, sha: base.sha, owned: true }
  return partitionSeedTemplate
}

function withPartitionFixture(
  exercise: (fixture: string, env: NodeJS.ProcessEnv, app: string) => void,
) {
  const seed = createPartitionSeed()
  const fixture = mkdtempSync(join(tmpdir(), 'kit-root-gate-part-'))
  try {
    cpSync(seed.dir, fixture, { recursive: true, verbatimSymlinks: true })
    const env = baseFixtureEnv(fixture)
    env.GITHUB_SHA = seed.sha
    exercise(fixture, env, join(fixture, 'apps/example-api'))
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

function assertReplayFloors(summaryPath: string, label: string) {
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
  for (const metric of ['statements', 'branches', 'functions', 'lines']) {
    assert.ok(summary.total[metric].pct >= 90, `${label}: ${metric} must pass its floor`)
  }
}

function partitionPlansAndNative() {
  withPartitionFixture((fixture, env, app) => {
    const kitWorkspaces = listKitWorkspaces(env)
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    function assertInvalidDeclarations(partitionFile: string) {
      for (const invalid of ['apps/acme-two 1', 'apps/missing 2', 'apps/example-api 2']) {
        writeFileSync(partitionFile, invalid)
        for (const options of [
          [],
          ['--coverage-plan'],
          ['--coverage-parts-plan'],
          joinArgs(fixture),
        ]) {
          const result = invoke(...options)
          assert.notEqual(result.status, 0, `invalid declaration accepted: ${invalid}`)
          assert.match(result.stderr, /invalid, duplicate, or stale partition/)
          assert.equal(existsSync(join(fixture, 'effects.txt')), false)
        }
      }
    }
    function assertProductPlans() {
      const productConfig = join(fixture, 'config/product')
      mkdirSync(productConfig, { recursive: true })
      const productApps = ['apps/acme-two', 'apps/acme-three', 'apps/acme-four']
      for (const ws of productApps) {
        mkdirSync(join(fixture, ws), { recursive: true })
        writeFileSync(
          join(fixture, ws, 'package.json'),
          JSON.stringify({
            name: ws.replace('/', '-'),
            scripts: { typecheck: 'tsc', 'test:coverage': 'vitest run --coverage' },
          }),
        )
      }
      writeFileSync(
        join(productConfig, 'coverage-order.txt'),
        productApps.map((ws) => `high ${ws}`).join('\n'),
      )
      const partitionFile = join(productConfig, 'coverage-partitions.txt')
      writeFileSync(partitionFile, productApps.map((ws, i) => `${ws} ${i + 2}`).join('\n'))
      const weightsFile = join(productConfig, 'coverage-file-weights.json')
      writeFileSync(weightsFile, JSON.stringify({ 'apps/acme-two': { 'src/test.ts': 10 } }))
      requireSuccess(invoke('--coverage-parts-plan'))
      for (const [workspace, message] of [
        ['apps/example-api', /wrong owner/],
        ['apps/missing', /stale weights App/],
      ] as const) {
        writeFileSync(weightsFile, JSON.stringify({ [workspace]: { 'src/test.ts': 10 } }))
        const result = invoke('--coverage-parts-plan')
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, message)
      }
      writeFileSync(weightsFile, '{invalid JSON')
      requireSuccess(invoke('--coverage-parts-plan'))
      writeFileSync(weightsFile, ' '.repeat(4 * 1024 * 1024 + 1))
      const tooLarge = invoke('--coverage-parts-plan')
      assert.notEqual(tooLarge.status, 0)
      assert.match(tooLarge.stderr, /weights file exceeds 4 MiB/)
      rmSync(weightsFile)
      const extendedParts = invoke('--coverage-parts-plan')
      const extendedGroups = invoke('--coverage-plan')
      requireSuccess(extendedParts)
      requireSuccess(extendedGroups)
      const descriptors = JSON.parse(extendedParts.stdout) as {
        id: string
        workspace: string
        indices: number[]
        count: number
      }[]
      const grouped = (JSON.parse(extendedGroups.stdout) as { workspaces: string[] }[]).flatMap(
        (g) => g.workspaces,
      )
      const declared = new Map([
        ['apps/example-api', 2] as [string, number],
        ...productApps.map((ws, i) => [ws, i + 2] as [string, number]),
      ])
      for (const [ws, count] of declared) {
        const matching = descriptors.filter((item) => item.workspace === ws)
        assert.equal(matching.length, 1)
        assert.equal(matching[0].id, ws.replace('/', '__'))
        assert.deepEqual(
          matching[0].indices,
          Array.from({ length: count }, (_, i) => i + 1),
        )
        assert.equal(matching[0].count, count)
        assert.ok(!grouped.includes(ws))
      }
      const bar = [...kitWorkspaces, ...productApps]
      assert.deepEqual([...grouped, ...declared.keys()].sort(), bar.sort())
      assert.equal(new Set(grouped).size, grouped.length)
      assertInvalidDeclarations(partitionFile)
      const retired = productApps[0]
      const remaining = productApps.slice(1).map((ws, i) => `${ws} ${i + 3}`)
      writeFileSync(partitionFile, remaining.join('\n'))
      writeFileSync(weightsFile, JSON.stringify({ [retired]: { 'src/test.ts': 10 } }))
      const stale = invoke('--coverage-plan')
      assert.notEqual(stale.status, 0)
      assert.match(stale.stderr, /remove its entry.*when removing its partition declaration/)
      rmSync(weightsFile)
      const retiredGroups = invoke('--coverage-plan')
      requireSuccess(retiredGroups)
      const groups = JSON.parse(retiredGroups.stdout) as { id: string; workspaces: string[] }[]
      const group = groups.find(({ workspaces }) => workspaces.includes(retired))
      assert.ok(group && group.workspaces.length > 1, 'retired Product App shares a coverage job')
      const parts = invoke('--coverage-parts-plan')
      requireSuccess(parts)
      const afterRetirement = JSON.parse(parts.stdout) as { workspace: string }[]
      assert.ok(!afterRetirement.some(({ workspace }) => workspace === retired))
      rmSync(productConfig, { recursive: true })
      for (const ws of productApps) rmSync(join(fixture, ws), { recursive: true })
    }
    assertProductPlans()
    function assertArtifactLinks(dirs: string[], label: string) {
      const linkedDir = join(fixture, `${label}-linked-dir`)
      symlinkSync(dirs[0], linkedDir)
      assert.throws(
        () => weightsFromBlobs('apps/example-api', [linkedDir, dirs[1]]),
        /real artifact directory/,
      )
      rmSync(linkedDir)
      for (const filename of ['part-1-2.json', 'blob-1-2.json']) {
        const original = join(dirs[0], filename)
        const moved = `${original}.original`
        renameSync(original, moved)
        symlinkSync(moved, original)
        assert.throws(() => weightsFromBlobs('apps/example-api', dirs), /not a regular file/)
        rmSync(original)
        renameSync(moved, original)
      }
    }
    function assertShuffledSort(files: string[], trace: string, index: number) {
      const nativeTrace = join(fixture, `native-order-${index}`)
      const nativeRun = command(app, { ...env, ORDER_TRACE: nativeTrace }, 'bunx', [
        'vitest',
        'run',
        ...files,
      ])
      requireSuccess(nativeRun)
      const nativeOrder = readFileSync(nativeTrace, 'utf8')
      assert.match(nativeOrder, /^RandomSequencer\n/)
      assert.equal(readFileSync(trace, 'utf8'), nativeOrder, 'native shuffled sort')
    }
    function assertNativeEquality() {
      const report = join(fixture, 'reference.json')
      const native = command(app, env, 'bunx', [
        'vitest',
        'run',
        '--coverage',
        '--reporter=json',
        `--outputFile.json=${report}`,
      ])
      requireSuccess(native)
      const reference = JSON.parse(readFileSync(report, 'utf8'))
      const summaryPath = join(fixture, 'coverage/example-api/coverage-summary.json')
      const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
      const weightsPath = join(fixture, 'config/kit/coverage-file-weights.json')
      const largeWeights = Object.fromEntries(
        Array.from({ length: 7000 }, (_, i) => [`unknown/${i}.test.ts`, 1]),
      )
      largeWeights['src/one.test.ts'] = 9000
      assert.ok(Buffer.byteLength(JSON.stringify(largeWeights)) > 136001)
      const expectedFiles = [
        'src/one.test.ts',
        'src/two.test.ts',
        'src/three.test.ts',
        'src/four.test.ts',
      ].sort()
      for (const [label, mode, weights] of [
        ['weighted', 'weighted', largeWeights],
        ['invalid fallback', 'native', { 'src/one.test.ts': -1 }],
      ] as const) {
        writeFileSync(weightsPath, JSON.stringify({ 'apps/example-api': weights }))
        const printed = command(fixture, env, process.execPath, [
          'run',
          'scripts/kit/root-gate-coverage-weights-cli.ts',
          'print',
          'apps/example-api',
        ])
        requireSuccess(printed)
        const assignment = JSON.parse(printed.stdout)
        assert.equal(assignment.mode, mode)
        assert.deepEqual(assignment.parts.flat().sort(), expectedFiles)
        assert.equal(new Set(assignment.parts.flat()).size, expectedFiles.length)
        const rawRoot = join(fixture, label.replace(' ', '-'))
        mkdirSync(rawRoot)
        const replayDir = join(fixture, `${label.replace(' ', '-')}-blobs`)
        mkdirSync(replayDir)
        for (const i of [1, 2]) {
          const dir = join(rawRoot, `coverage-raw-12345-1-apps__example-api-${i}-of-2`)
          const trace = join(fixture, `weighted-order-${label}-${i}`)
          const weightedRun = command(fixture, { ...env, ORDER_TRACE: trace }, process.execPath, [
            'run',
            'validate:full',
            '--',
            '--ci-coverage-part',
            'apps/example-api',
            `${i}/2`,
            '--raw',
            dir,
          ])
          requireSuccess(weightedRun)
          const blob = JSON.parse(readFileSync(join(dir, `blob-${i}-2.json`), 'utf8'))
          const files = blob[Number(blob[0][1])]
            .map((ref: string) => {
              const task = blob[Number(ref)]
              return blob[Number(task.name)]
            })
            .sort()
          assert.deepEqual(files, [...assignment.parts[i - 1]].sort(), `${label} part ${i}`)
          if (label === 'weighted') assertShuffledSort(assignment.parts[i - 1], trace, i)
          copyFileSync(join(dir, `blob-${i}-2.json`), join(replayDir, `blob-${i}.json`))
        }
        const dirs = [1, 2].map((i) =>
          join(rawRoot, `coverage-raw-12345-1-apps__example-api-${i}-of-2`),
        )
        const refreshed = weightsFromBlobs('apps/example-api', dirs)
        assert.deepEqual(Object.keys(refreshed), expectedFiles)
        assert.ok(Object.values(refreshed).every((duration) => duration > 0))
        assert.throws(
          () => weightsFromBlobs('apps/example-api', dirs.slice(0, 1)),
          /incomplete part set/,
        )
        assertArtifactLinks(dirs, label)
        const receipt = join(fixture, 'root-coverage-apps__example-api.json')
        requireSuccess(
          invoke('--ci-coverage-merge', 'apps/example-api', '--raw', rawRoot, '--receipt', receipt),
        )
        assert.deepEqual(JSON.parse(readFileSync(summaryPath, 'utf8')), summary, label)
        const replayReport = join(fixture, `${label.replace(' ', '-')}.json`)
        requireSuccess(
          command(app, env, 'bunx', [
            'vitest',
            'run',
            '--coverage',
            `--merge-reports=${replayDir}`,
            '--reporter=json',
            `--outputFile.json=${replayReport}`,
          ]),
        )
        const replay = JSON.parse(readFileSync(replayReport, 'utf8'))
        assert.equal(replay.numTotalTests, reference.numTotalTests, label)
        assert.deepEqual(
          replay.testResults.map((item: { name: string }) => item.name).sort(),
          reference.testResults.map((item: { name: string }) => item.name).sort(),
          label,
        )
        rmSync(receipt)
      }
      rmSync(weightsPath)
    }
    assertNativeEquality()
    const plan = invoke('--coverage-parts-plan')
    requireSuccess(plan)
    assert.deepEqual(JSON.parse(plan.stdout), [
      { id: 'apps__example-api', workspace: 'apps/example-api', count: 2, indices: [1, 2] },
    ])
    const groups = invoke('--coverage-plan')
    requireSuccess(groups)
    assert.ok(
      !JSON.parse(groups.stdout).some((group: { workspaces: string[] }) =>
        group.workspaces.includes('apps/example-api'),
      ),
    )
    assert.notEqual(
      invoke(
        '--ci-coverage-shard',
        'apps/example-api',
        '--receipt',
        join(fixture, 'root-coverage-apps__example-api.json'),
      ).status,
      0,
    )
    assert.notEqual(
      invoke('--ci-coverage-part', 'apps/example-api', '3/2', '--raw', join(fixture, 'invalid'))
        .status,
      0,
    )
    assert.notEqual(
      invoke('--ci-coverage-part', 'apps/example-api', '1/3', '--raw', join(fixture, 'invalid'))
        .status,
      0,
    )
  })
}

function partitionMergeAndAdmission() {
  withPartitionFixture((fixture, env, app) => {
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const raw = join(fixture, 'raw')
    mkdirSync(raw)
    const part = (i: number) => join(raw, `coverage-raw-12345-1-apps__example-api-${i}-of-2`)
    // A part 230 s into its five-minute job warns once; the margin never changes its outcome.
    const timedPart = (i: number, elapsed: number) =>
      command(
        fixture,
        {
          ...env,
          COVERAGE_PART_STARTED_AT: `${Math.floor(Date.now() / 1000) - elapsed}`,
          COVERAGE_PART_TIMEOUT_MINUTES: '5',
        },
        process.execPath,
        [
          'run',
          'validate:full',
          '--',
          '--ci-coverage-part',
          'apps/example-api',
          `${i}/2`,
          '--raw',
          part(i),
        ],
      )
    const warnings = (output: string) =>
      output.split('\n').filter((line) => line.startsWith('::warning ')).length
    for (const [i, elapsed, warned] of [
      [1, 230, 1],
      [2, 0, 0],
    ] as const) {
      const result = timedPart(i, elapsed)
      requireSuccess(result)
      assert.equal(warnings(result.stdout), warned, result.stdout)
      if (i === 1) {
        const summary = JSON.parse(
          readFileSync(join(fixture, 'coverage/example-api/coverage-summary.json'), 'utf8'),
        )
        assert.ok(summary.total.lines.pct < 90, 'a real partial report is below the full floor')
      }
    }
    const reused = timedPart(1, 230)
    assert.notEqual(reused.status, 0, 'existing raw staging cannot be reused')
    assert.equal(warnings(reused.stdout), 1, reused.stdout)
    const receipt = join(fixture, 'root-coverage-apps__example-api.json')
    const merge = () =>
      invoke('--ci-coverage-merge', 'apps/example-api', '--raw', raw, '--receipt', receipt)
    requireSuccess(merge())
    assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).partition.count, 2)
    rmSync(receipt)
    const tools = join(fixture, 'recording-bin')
    const calls = join(fixture, 'native-calls')
    mkdirSync(tools)
    writeFileSync(
      join(tools, 'bunx'),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexec '${process.execPath}' x "$@"\n`,
    )
    chmodSync(join(tools, 'bunx'), 0o755)
    env.PATH = `${tools}:${env.PATH}`
    const wrapper = join(tools, 'bunx')
    const originalWrapper = readFileSync(wrapper, 'utf8')
    function assertSplitDiagnostics() {
      for (const [first, second, marker] of [
        [':', ':fragment', '::fragment'],
        ['#', '#[fragment', '##[fragment'],
      ]) {
        writeFileSync(
          wrapper,
          `#!/bin/sh
if [ "$2" = list ]; then
  '${process.execPath}' x "$@" || exit $?
  printf '%s' '${first}'
else
  printf '%s\\n' '${second}'
  exec '${process.execPath}' x "$@"
fi
`,
        )
        const result = merge()
        requireSuccess(result)
        assert.ok(!result.stdout.includes(marker), result.stdout)
        assert.ok(result.stdout.includes(`${first}\n${second}`), result.stdout)
        assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).complete, true)
        rmSync(receipt)
      }
    }
    assertSplitDiagnostics()
    writeFileSync(wrapper, originalWrapper)
    const file = join(part(1), 'part-1-2.json')
    const original = readFileSync(file, 'utf8')
    const { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash } =
      JSON.parse(original)
    const bound = { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash }
    const refuseBeforeNative = (label: string) => {
      rmSync(calls, { force: true })
      const stage = mkdtempSync(join(fixture, 'admission-'))
      try {
        assert.throws(
          () => stageParts(fixture, 'apps/example-api', 2, raw, bound, stage),
          /./,
          label,
        )
        assert.equal(existsSync(calls), false, `${label} ran native Vitest`)
        assert.equal(existsSync(receipt), false)
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    }
    function assertArtifactAdmission() {
      for (const [key, value] of Object.entries({
        version: 2,
        kind: 'other',
        workspace: 'apps/foreign',
        complete: false,
        exitCode: 1,
        count: 3,
        index: 2,
        repository: 'foreign/repo',
        checkoutSha: 'f'.repeat(40),
        runId: '999',
        runAttempt: '2',
        recipeHash: 'f'.repeat(64),
        runnerHash: 'f'.repeat(64),
        vitestVersion: '0.0.0',
        blobSha256: 'a'.repeat(64),
      })) {
        const changed = JSON.parse(original)
        changed[key] = value
        writeFileSync(file, JSON.stringify(changed))
        refuseBeforeNative(`reject ${key}`)
      }
      writeFileSync(file, original)
      const blobOne = join(part(1), 'blob-1-2.json')
      const originalBlob = readFileSync(blobOne)
      writeFileSync(blobOne, Buffer.concat([originalBlob, Buffer.from(' ')]))
      refuseBeforeNative('blob bytes changed without updating manifest')
      writeFileSync(blobOne, originalBlob)
      const helper = join(fixture, 'scripts/kit/root-gate-parts.ts')
      const helperOriginal = readFileSync(helper, 'utf8')
      writeFileSync(helper, `${helperOriginal}\n// changed runner fixture\n`)
      rmSync(calls, { force: true })
      const changedRunner = merge()
      assert.notEqual(changedRunner.status, 0, 'runner helper changed after part production')
      assert.equal(existsSync(calls), false, 'changed runner ran native Vitest')
      assert.equal(existsSync(receipt), false)
      writeFileSync(helper, helperOriginal)
    }
    assertArtifactAdmission()
    const omitted = join(app, 'src/omitted.test.ts')
    writeFileSync(omitted, "import { test } from 'vitest'\ntest('omitted', () => {})\n")
    const omittedResult = merge()
    assert.notEqual(omittedResult.status, 0)
    assert.match(omittedResult.stderr, /merged test file inventory mismatch/)
    assert.equal(existsSync(receipt), false)
    rmSync(omitted)
    const configPath = join(app, 'vitest.config.ts')
    const config = readFileSync(configPath, 'utf8')
    writeFileSync(
      configPath,
      config.replace(
        'test: { coverage:',
        "plugins: [{ name: 'warning-fixture', configResolved() { if (process.argv.includes('--merge-reports')) console.error('::sample%##[text\\rnext Excluding it from coverage.') } }], test: { coverage:",
      ),
    )
    const warning = merge()
    assert.notEqual(warning.status, 0)
    assert.match(warning.stderr, /native Vitest silently excluded a file from coverage/)
    assert.ok(warning.stdout.includes(':\\:sample%#\\#[text\\rnext Excluding it from coverage.'))
    assert.ok(!warning.stdout.includes('::sample%##['))
    assert.equal(existsSync(receipt), false)
    writeFileSync(configPath, config)
    writeFileSync(join(part(1), 'extra'), 'x')
    refuseBeforeNative('extra raw entry')
    rmSync(join(part(1), 'extra'))
    const extra = `${part(2)}.extra`
    cpSync(part(2), extra, { recursive: true })
    refuseBeforeNative('extra artifact')
    rmSync(extra, { recursive: true })
    const passingSecond = join(fixture, 'passing-part-2')
    renameSync(part(2), passingSecond)
    refuseBeforeNative('missing part')
    assert.equal(existsSync(receipt), false)
    // go-silex/unkillable-kit#527: a later attempt sees none of these attempt 1 parts.
    rmSync(calls, { force: true })
    const rerun = command(fixture, { ...env, GITHUB_RUN_ATTEMPT: '2' }, process.execPath, [
      'run',
      'validate:full',
      '--',
      '--ci-coverage-merge',
      'apps/example-api',
      '--raw',
      raw,
      '--receipt',
      receipt,
    ])
    assert.equal(rerun.status, 1, rerun.stdout + rerun.stderr)
    assert.match(
      rerun.stderr,
      /^root-gate: raw artifact inventory mismatch\. Attempt 2 accepts only its own evidence, never an earlier attempt's, so a rerun of only the failed jobs cannot pass: if it was one, use "Re-run all jobs" on the same SHA \(gh run rerun without --failed\)$/m,
    )
    assert.equal(existsSync(calls), false, 'a partial rerun ran native Vitest')
    assert.equal(existsSync(receipt), false)
    cpSync(part(1), part(2), { recursive: true })
    const blob = readFileSync(join(part(2), 'blob-1-2.json'))
    rmSync(join(part(2), 'blob-1-2.json'))
    writeFileSync(join(part(2), 'blob-2-2.json'), blob)
    const second = JSON.parse(original)
    second.index = 2
    second.blobSha256 = createHash('sha256').update(blob).digest('hex')
    rmSync(join(part(2), 'part-1-2.json'))
    writeFileSync(join(part(2), 'part-2-2.json'), JSON.stringify(second))
    assert.notEqual(merge().status, 0, 'duplicate replay must not hide an omitted file')
    assert.equal(existsSync(receipt), false)
  })
}

function partitionFloorsAndFailedReplay() {
  withPartitionFixture((fixture, env, app) => {
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const raw = join(fixture, 'raw')
    mkdirSync(raw)
    const part = (i: number) => join(raw, `coverage-raw-12345-1-apps__example-api-${i}-of-2`)
    const receipt = join(fixture, 'root-coverage-apps__example-api.json')
    const merge = () =>
      invoke('--ci-coverage-merge', 'apps/example-api', '--raw', raw, '--receipt', receipt)

    writeFileSync(join(app, 'src/uncovered.ts'), 'export function uncovered() { return 42 }\n')
    for (const i of [1, 2])
      requireSuccess(invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', part(i)))
    assert.notEqual(merge().status, 0, 'full merged coverage must enforce original floors')
    assert.equal(existsSync(receipt), false)
    rmSync(join(app, 'src/uncovered.ts'))
    for (const i of [1, 2]) {
      rmSync(part(i), { recursive: true })
      requireSuccess(invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', part(i)))
    }

    const testPath = join(app, 'src/one.test.ts')
    for (const [label, source] of [
      [
        'failing test',
        "import { test, expect } from 'vitest'\nimport { one } from './one'\ntest('failure', () => { expect(one()).toBe('one'); expect(1).toBe(2) })\n",
      ],
      [
        'unhandled error',
        "import { test, expect } from 'vitest'\nimport { one } from './one'\ntest('error', () => { expect(one()).toBe('one'); queueMicrotask(() => { throw new Error('unhandled') }) })\n",
      ],
      [
        'silent exclusion',
        "import { test } from 'vitest'\ntest('warning', () => { console.error('Excluding it from coverage.') })\n",
      ],
    ]) {
      writeFileSync(testPath, source)
      const results = [1, 2].map((i) => {
        const target = join(fixture, `${label.replace(' ', '-')}-${i}`)
        const result = invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', target)
        if (result.status !== 0) assert.equal(existsSync(join(target, `part-${i}-2.json`)), false)
        return { i, target, result }
      })
      const failed = results.find(({ result }) => result.status !== 0)
      assert.ok(failed, `${label} must refuse a part`)
      if (label !== 'silent exclusion') {
        const path = join(part(failed.i), `blob-${failed.i}-2.json`)
        const manifestPath = join(part(failed.i), `part-${failed.i}-2.json`)
        const savedBlob = readFileSync(path)
        const savedManifest = readFileSync(manifestPath, 'utf8')
        const failingBlob = readFileSync(join(failed.target, `blob-${failed.i}-2.json`))
        writeFileSync(path, failingBlob)
        const changed = JSON.parse(savedManifest)
        changed.blobSha256 = createHash('sha256').update(failingBlob).digest('hex')
        writeFileSync(manifestPath, JSON.stringify(changed))
        const summaryPath = join(fixture, 'coverage/example-api/coverage-summary.json')
        rmSync(summaryPath, { force: true })
        const replay = merge()
        assert.notEqual(replay.status, 0)
        assert.match(replay.stderr, /native Vitest command failed/)
        assert.match(replay.stdout, label === 'failing test' ? /failure/ : /unhandled/i)
        assert.doesNotMatch(`${replay.stdout}\n${replay.stderr}`, /ERROR:\s*Coverage for/i)
        assertReplayFloors(summaryPath, label)
        assert.equal(existsSync(receipt), false)
        writeFileSync(path, savedBlob)
        writeFileSync(manifestPath, savedManifest)
      }
    }
  })
}

function partitionForeignAndMissing() {
  withPartitionFixture((fixture, env, app) => {
    const invoke = (...args: string[]) =>
      command(fixture, env, process.execPath, ['run', 'validate:full', '--', ...args])
    const raw = join(fixture, 'raw')
    mkdirSync(raw)
    const part = (i: number) => join(raw, `coverage-raw-12345-1-apps__example-api-${i}-of-2`)
    const receipt = join(fixture, 'root-coverage-apps__example-api.json')
    const merge = () =>
      invoke('--ci-coverage-merge', 'apps/example-api', '--raw', raw, '--receipt', receipt)
    const configPath = join(app, 'vitest.config.ts')
    const config = readFileSync(configPath, 'utf8')
    const testPath = join(app, 'src/one.test.ts')
    const goodTest = readFileSync(testPath, 'utf8')

    writeFileSync(join(fixture, 'foreign.ts'), "export function foreign() { return 'foreign' }\n")
    writeFileSync(
      testPath,
      `${goodTest}\nimport { foreign } from '../../../foreign'\ntest('foreign', () => expect(foreign()).toBe('foreign'))\n`,
    )
    writeFileSync(
      configPath,
      config.replace(
        "include: ['src/*.ts']",
        "allowExternal: true, include: ['src/*.ts', '../../foreign.ts']",
      ),
    )
    for (const i of [1, 2])
      requireSuccess(invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', part(i)))
    const foreign = merge()
    assert.notEqual(foreign.status, 0)
    assert.match(foreign.stderr, /foreign coverage path/)
    assert.equal(existsSync(receipt), false)

    writeFileSync(testPath, goodTest)
    const foreignDir = join(fixture, 'foreign-tests')
    mkdirSync(foreignDir)
    writeFileSync(join(foreignDir, 'outside.test.ts'), "test('outside', () => {})\n")
    writeFileSync(
      configPath,
      config.replace(
        'test: { coverage:',
        "test: { globals: true, include: ['src/*.test.ts', '../../foreign-tests/*.test.ts'], coverage:",
      ),
    )
    for (const i of [1, 2]) {
      rmSync(part(i), { recursive: true })
      requireSuccess(invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', part(i)))
    }
    const foreignTest = merge()
    assert.notEqual(foreignTest.status, 0)
    assert.match(foreignTest.stderr, /foreign test path/)
    assert.equal(existsSync(receipt), false)
    const summaryPath = join(fixture, 'coverage/example-api/coverage-summary.json')
    assertReplayFloors(summaryPath, 'foreign test')
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'))
    for (const path of Object.keys(summary)) {
      assert.ok(path === 'total' || path.startsWith(`${app}/`), `foreign coverage: ${path}`)
    }

    writeFileSync(configPath, config.replace("reporter: ['json-summary']", "reporter: ['text']"))
    for (const i of [1, 2]) {
      rmSync(part(i), { recursive: true })
      requireSuccess(invoke('--ci-coverage-part', 'apps/example-api', `${i}/2`, '--raw', part(i)))
    }
    const missingSummary = merge()
    assert.notEqual(missingSummary.status, 0)
    assert.match(missingSummary.stderr, /missing coverage-summary\.json for apps\/example-api/)
    assert.equal(existsSync(receipt), false)
  })
}

const testCases: Record<string, () => void> = {
  partitionPlansAndNative,
  partitionFloorsAndFailedReplay,
  partitionForeignAndMissing,
  partitionMergeAndAdmission,
  toolingShards,
  installOnlyBunfig,
  kitWorkspaceBunfig,
  joinAdmission,
  outerProofJoin,
  toolingLocal,
  toolingShardOverlap,
  coreBatches,
  refuseCoverageListing,
  liveCoverageShardJoin,
  consumerCoverageShardJoin,
  fullAndPlan,
  toolingAndPlan,
  hermeticRunner,
  hermeticFullLane,
  coverageShard,
  declaredPartitions,
  emptyPartitionJoin,
  coveragePlan,
  sameRunJoin,
  inertJoinDiagnostics,
  partialCloneCore,
  toolingRunFaults,
  toolingLogRefused,
  toolingDurations,
  weightedPartitionPlanning,
  partTimeoutMargin,
  partialRerunRaw,
}

async function runWorker(baseDir: string, baseSha: string, partDir: string, partSha: string) {
  fixtureTemplates.set(DEFAULT_COVERAGE_SCRIPT, { dir: baseDir, sha: baseSha, owned: false })
  partitionSeedTemplate = { dir: partDir, sha: partSha, owned: false }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const name = line.trim()
      if (!name) continue
      const fn = testCases[name]
      if (!fn) {
        writeSync(3, `${JSON.stringify({ ok: false, error: `Unknown test case: ${name}` })}\n`)
        continue
      }
      try {
        fn()
        writeSync(3, `${JSON.stringify({ ok: true })}\n`)
      } catch (error) {
        const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
        writeSync(3, `${JSON.stringify({ ok: false, error: `${name}: ${message}` })}\n`)
      }
    }
  } finally {
    cleanupTemplates()
  }
}

const WORKER_CASE_TIMEOUT_MS = 120_000
const WORKER_EXIT_TIMEOUT_MS = 10_000

function workerReplyError(next: string, reply: IteratorResult<string>): string | undefined {
  if (reply.done) return `root-gate worker closed while running ${next}`
  const parsed = JSON.parse(reply.value) as { ok: boolean; error?: string }
  return parsed.ok ? undefined : (parsed.error ?? `worker failed on ${next}`)
}

async function awaitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => string,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then((value) => ({ ok: true as const, value })),
      new Promise<{ ok: false; error: string }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: onTimeout() }), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function runPoolWorker(
  queue: string[],
  workerArgs: string[],
  workerEnv: NodeJS.ProcessEnv,
  activeChildren: Set<ReturnType<typeof spawn>>,
  isStopped: () => boolean,
  setFailed: (message: string) => void,
) {
  if (isStopped()) return
  const child = spawn(process.execPath, workerArgs, {
    cwd: join(kitScripts, '../..'),
    env: workerEnv,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
  })
  activeChildren.add(child)
  const stdin = child.stdin
  assert.ok(stdin)
  stdin.on('error', () => {})
  const replyStream = child.stdio[3] as NodeJS.ReadableStream
  const replies = createInterface({ input: replyStream, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]()
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      activeChildren.delete(child)
      setFailed(`root-gate worker spawn error: ${error.message}`)
      resolve(1)
    })
    child.once('exit', (code) => {
      activeChildren.delete(child)
      resolve(code)
    })
  })
  let forceKill = false
  try {
    while (!isStopped()) {
      const next = queue.shift()
      if (!next) break
      stdin.write(`${next}\n`)
      const reply = await awaitWithTimeout(replies.next(), WORKER_CASE_TIMEOUT_MS, () => {
        forceKill = true
        return `root-gate worker timed out on ${next} after ${WORKER_CASE_TIMEOUT_MS}ms`
      })
      if (!reply.ok) {
        setFailed(reply.error)
        break
      }
      if (isStopped()) break
      const error = workerReplyError(next, reply.value)
      if (error) {
        setFailed(error)
        break
      }
    }
  } catch (error) {
    forceKill = true
    setFailed(error instanceof Error ? (error.stack ?? error.message) : String(error))
  } finally {
    stdin.end()
    await drainWorkerExit(child, exited, forceKill, isStopped, setFailed)
  }
}

async function drainWorkerExit(
  child: ReturnType<typeof spawn>,
  exited: Promise<number | null>,
  forceKill: boolean,
  isStopped: () => boolean,
  setFailed: (message: string) => void,
) {
  if (forceKill) killProcessTree(child, 'SIGTERM')
  const exitResult = await awaitWithTimeout(exited, WORKER_EXIT_TIMEOUT_MS, () => {
    killProcessTree(child, 'SIGKILL')
    return `root-gate worker did not exit within ${WORKER_EXIT_TIMEOUT_MS}ms`
  })
  if (!exitResult.ok) {
    setFailed(exitResult.error)
    await awaitWithTimeout(exited, 2_000, () => exitResult.error)
  } else if (!isStopped() && exitResult.value !== 0) {
    setFailed(`root-gate worker exited with status ${exitResult.value}`)
  }
}

function firstRejectedMessage(settled: PromiseSettledResult<unknown>[]): string | undefined {
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      return outcome.reason instanceof Error
        ? (outcome.reason.stack ?? outcome.reason.message)
        : String(outcome.reason)
    }
  }
  return undefined
}

async function runCoordinator() {
  const runTmp = realpathSync(mkdtempSync(join(tmpdir(), 'kit-root-gate-run-')))
  const activeChildren = new Set<ReturnType<typeof spawn>>()
  let cancelledSignal: NodeJS.Signals | undefined
  let failed: string | undefined
  const queue = Object.keys(testCases)
  const detachSignals = attachSignalForwarding(activeChildren, (signal) => {
    cancelledSignal ??= signal
    queue.length = 0
  })
  try {
    templateParentDir = join(runTmp, 'templates')
    mkdirSync(templateParentDir)
    const workerTmp = join(runTmp, 'workers')
    mkdirSync(workerTmp)
    const baseTemplate = createFixtureTemplate(DEFAULT_COVERAGE_SCRIPT)
    const partSeed = createPartitionSeed()
    if (!cancelledSignal) {
      const workerCount = Math.max(1, Math.min(4, availableParallelism()))
      const workerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        TMPDIR: workerTmp,
        TEMP: workerTmp,
        TMP: workerTmp,
      }
      const workerArgs = [
        ...gateFlags,
        '--no-install',
        'run',
        '--preload',
        join(kitScripts, 'lib/hermetic-git-preload.ts'),
        import.meta.path,
        '--worker',
        baseTemplate.dir,
        baseTemplate.sha,
        partSeed.dir,
        partSeed.sha,
      ]
      const settled = await Promise.allSettled(
        Array.from({ length: workerCount }, () =>
          runPoolWorker(
            queue,
            workerArgs,
            workerEnv,
            activeChildren,
            () => failed !== undefined || cancelledSignal !== undefined,
            (message) => {
              failed ??= message
            },
          ),
        ),
      )
      failed ??= firstRejectedMessage(settled)
    }
    if (!cancelledSignal && failed) throw new Error(failed)
    if (!cancelledSignal) {
      console.log('PASS same-run Core and Coverage join; missing Coverage refused')
      console.log('PASS full execution, plan, fail-fast and join admission guards')
      console.log('PASS coverage listing modes refused in full and Coverage group')
    }
  } finally {
    detachSignals()
    templateParentDir = undefined
    cleanupTemplates()
    rmSync(runTmp, { recursive: true, force: true })
  }
  if (cancelledSignal) process.kill(process.pid, cancelledSignal)
}

if (process.argv[2] === '--worker') {
  const [, , , baseDir, baseSha, partDir, partSha] = process.argv
  await runWorker(baseDir, baseSha, partDir, partSha)
} else {
  await runCoordinator()
}
