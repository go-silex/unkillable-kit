import './root-gate-local-selection.test'
import './root-gate-tooling-scope.test'
import assert from 'node:assert/strict'
import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { linkModules } from './lib/fixture-modules'
import { OMISSION_FILE, ZONES_FILE } from './lib/kit-apps'
import { packCoverage } from './root-gate-coverage'
import { weightsFromBlobs } from './root-gate-coverage-measure'
import { gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'

const repo = join(import.meta.dirname, '../..')
const app = 'apps/product-fixture'
const kitApp = 'apps/example-api'
const typecheck = 'tsc --noEmit'
const coverage = 'vitest run --coverage'
const { scripts: rootScripts } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
const thinTasks = recipeTasks(rootScripts['validate:full']).filter(
  (task) => task === 'typecheck' || task === 'test:coverage',
)
const thinRecipe = `${rootGateLaunch} ${thinTasks.join(' ')}`

function checked(result: SpawnSyncReturns<string>): string {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return result.stdout.trim()
}

function failed(result: SpawnSyncReturns<string>, cause: RegExp) {
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(`${result.stdout}\n${result.stderr}`, cause)
}

function setup(fixtureRoot: string) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GIT_|GITHUB_|COVERAGE_|TURBO_)/.test(key)),
  )
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Root fixture',
    GIT_AUTHOR_EMAIL: 'root-fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Root fixture',
    GIT_COMMITTER_EMAIL: 'root-fixture@example.invalid',
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'kit/root-fixture',
    GITHUB_RUN_ID: '12345',
    GITHUB_RUN_ATTEMPT: '1',
    TURBO_TELEMETRY_DISABLED: '1',
  })

  function command(executable: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
    const result = spawnSync(executable, args, {
      cwd: fixtureRoot,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
    })
    if (result.error) throw result.error
    return result
  }
  const bun = (...args: string[]) => command(process.execPath, args)
  const gate = (...args: string[]) => bun('run', 'validate:full', '--', ...args)
  const git = (...args: string[]) => checked(command('git', args))

  function put(path: string, text: string) {
    const target = join(fixtureRoot, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, text)
  }
  function json(path: string, value: unknown) {
    put(path, `${JSON.stringify(value, null, 2)}\n`)
  }
  function copy(path: string) {
    const target = join(fixtureRoot, path)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(repo, path), target)
  }
  function manifest(workspaces = ['apps/*', 'packages/*']) {
    json('package.json', {
      name: 'root-gate-fixture',
      private: true,
      trustedDependencies: [],
      packageManager: `bun@${Bun.version}`,
      workspaces,
      scripts: {
        'validate:full': thinRecipe,
        typecheck: rootScripts.typecheck,
        'test:coverage': rootScripts['test:coverage'],
      },
    })
  }
  function workspace(path: string, scripts: Record<string, string>) {
    json(`${path}/package.json`, { name: path.replace('/', '-'), private: true, scripts })
  }
  function source(path: string, text: string) {
    put(`${path}/src/value.ts`, text)
    json(`${path}/tsconfig.json`, {
      compilerOptions: { strict: true, types: [] },
      files: ['src/value.ts'],
    })
  }
  function commit(message: string) {
    git('add', '--all')
    git('commit', '-qm', message)
    env.GITHUB_SHA = git('rev-parse', 'HEAD')
    return env.GITHUB_SHA
  }

  for (const name of readdirSync(join(repo, 'scripts/kit'))) {
    if (/^root-gate(?:-.*)?\.ts$/.test(name) && !name.endsWith('.test.ts'))
      copy(`scripts/kit/${name}`)
  }
  for (const path of [
    'scripts/kit/check-lock-provenance.ts',
    'scripts/kit/check-release-age-excludes.ts',
    'scripts/kit/lib/jsonc-strict.ts',
    'scripts/kit/lib/kit-apps.ts',
    'scripts/kit/lib/root-gate-receipt.ts',
    'scripts/kit/lib/tooling-shards.ts',
    'scripts/kit/lib/workflow-log.ts',
    'scripts/kit/lib/checkout-ls-files.ts',
    'scripts/kit/lib/checkout-integrity.ts',
    'scripts/kit/resolve-tree-identity.ts',
    'scripts/kit/select-tooling.ts',
    'scripts/kit/test-coverage.ts',
    'scripts/kit/print-coverage-summary.ts',
    'config/kit/zero-edit-zones.json',
    'config/kit/bunfig.gates.toml',
    'config/kit/lock-policy.json',
    'packages/config/vitest-coverage.mts',
  ]) {
    copy(path)
  }
  const provenance = 'scripts/kit/lock-provenance'
  cpSync(join(repo, provenance), join(fixtureRoot, provenance), { recursive: true })
  manifest()
  json('bun.lock', { lockfileVersion: 1, workspaces: { '': {} }, packages: {} })
  json('turbo.json', { tasks: { typecheck: { cache: false } } })
  put('.gitignore', 'node_modules/\n/.turbo/\n/coverage/\n/receipts/\n/event.json\n')
  const listed = checked(
    command(process.execPath, [...gateFlags, 'run', 'scripts/kit/test-coverage.ts'], {
      COVERAGE_LIST_KIT: '1',
    }),
  )
  for (const path of listed.split('\n')) workspace(path, { 'test:coverage': coverage })
  workspace(kitApp, { typecheck, 'test:coverage': coverage })
  source(kitApp, 'export const value: number = 1\n')
  linkModules(join(repo, 'node_modules'), join(fixtureRoot, 'node_modules'))
  mkdirSync(join(fixtureRoot, 'receipts'))
  git('init', '-q', '-b', 'main')

  return { root: fixtureRoot, manifest, workspace, source, put, json, commit, bun, gate, git, env }
}
// Product-only inventories use the default weight and retain bar order within each bin.
for (const [count, expectedGroups] of [
  [3, 1],
  [4, 2],
] as const) {
  const inventory = Array.from({ length: count }, (_, index) => `apps/product-${index + 1}`)
  const groups = packCoverage(inventory, inventory)
  assert.equal(groups.length, expectedGroups)
  const packed = groups.flatMap(({ workspaces }) => workspaces)
  assert.deepEqual([...packed].sort(), [...inventory].sort())
  assert.equal(new Set(packed).size, inventory.length)
  for (const { workspaces } of groups)
    assert.deepEqual(
      workspaces,
      inventory.filter((workspace) => workspaces.includes(workspace)),
    )
}

const fixtureRoot = mkdtempSync(join(tmpdir(), 'product-root-gate-'))
try {
  const { manifest, workspace, source, put, json, commit, bun, gate, git, env } = setup(fixtureRoot)
  const coreReceipt = join(fixtureRoot, 'receipts/root-core.json')
  const coverageReceipt = join(fixtureRoot, 'receipts/root-coverage-apps__product-fixture.json')
  const core = () => gate('--ci-group', 'core', '--receipt', coreReceipt)
  const shard = () => gate('--ci-coverage-shard', app, '--receipt', coverageReceipt)
  const joinReceipts = (coverageResult = 'success', partsResult = 'skipped') =>
    gate(
      '--ci-join',
      join(fixtureRoot, 'receipts'),
      '--producers-result',
      'success',
      '--coverage-result',
      coverageResult,
      '--parts-result',
      partsResult,
    )

  function mergePullRequest(branch: string, change: () => void) {
    const base = git('rev-parse', 'HEAD')
    git('switch', '-qc', branch)
    change()
    const head = commit(`PR head: ${branch}`)
    git('switch', '-q', 'main')
    git('merge', '-q', '--no-ff', '-m', `Synthetic PR merge: ${branch}`, head)
    env.GITHUB_SHA = git('rev-parse', 'HEAD')
    env.GITHUB_EVENT_NAME = 'pull_request'
    env.GITHUB_EVENT_PATH = join(fixtureRoot, 'event.json')
    json('event.json', { pull_request: { base: { sha: base }, head: { sha: head } } })
  }

  function configureCoverage(floor: string, options = '') {
    put(
      `${app}/vitest.config.mts`,
      `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: {
  maxWorkers: 1,
  coverage: { ...makeCoverage('product-fixture'${floor}), ${options} },
} }
`,
    )
  }

  // Bare Kit core succeeds with only protected App manifests.
  checked(bun('install', '--lockfile-only', '--offline'))
  const zones = JSON.parse(readFileSync(join(fixtureRoot, ZONES_FILE), 'utf8'))
  json(ZONES_FILE, {
    ...zones,
    omittable_apps: [...new Set(['example-api', ...zones.omittable_apps])],
  })
  const inherited = commit('Bare Kit')
  failed(gate('--local-pre-push', 'origin', ''), /invalid or ambiguous local pre-push/)
  failed(
    gate('--local-pre-push', 'origin', '', '--coverage-plan'),
    /invalid or ambiguous local pre-push/,
  )
  assert.match(checked(core()), /apps-example-api:typecheck/)
  rmSync(coreReceipt)

  // With no Product Apps, a Product-docs-only PR selects neither Coverage producer.
  mergePullRequest('product-docs', () => put('docs/product/notes.txt', 'Product notes.\n'))
  assert.deepEqual(JSON.parse(checked(gate('--coverage-plan'))), [])
  assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [])
  assert.match(checked(core()), /apps-example-api:typecheck/)
  assert.match(checked(joinReceipts('skipped', 'skipped')), /full Root passed by current-run join/)
  for (const result of ['failure', 'cancelled']) {
    failed(joinReceipts(result, 'skipped'), /coverage producer did not succeed/)
    failed(joinReceipts('skipped', result), /coverage partitions producer did not succeed/)
  }
  rmSync(coreReceipt)
  delete env.GITHUB_EVENT_NAME
  delete env.GITHUB_EVENT_PATH

  // ADR-0024 D2: a Product declaration names Product Apps only. Accepting a Kit workspace would
  // let a Product-only pull request change that workspace's CI topology without running it.
  function refusesKitDeclaration(cause: RegExp) {
    for (const options of [['--coverage-plan'], ['--coverage-parts-plan'], []])
      failed(gate(...options), cause)
    failed(joinReceipts('skipped', 'skipped'), cause)
  }
  mergePullRequest('kit-app-partition', () =>
    put('config/product/coverage-partitions.txt', 'apps/starter-web 2\n'),
  )
  refusesKitDeclaration(
    /coverage-partitions\.txt declares Product Apps only, not apps\/starter-web/,
  )
  rmSync(join(fixtureRoot, 'config/product/coverage-partitions.txt'))
  workspace('packages/extra', { 'test:coverage': coverage })
  put('config/product/coverage-order.txt', 'medium packages/extra\n')
  checked(bun('install', '--lockfile-only', '--offline'))
  commit('A Product file tiers a Kit-owned package')
  mergePullRequest('kit-package-tier', () =>
    put('config/product/coverage-order.txt', 'high packages/extra\n'),
  )
  refusesKitDeclaration(/coverage-order\.txt:1: packages\/extra is not a Product App/)
  rmSync(join(fixtureRoot, 'packages/extra'), { recursive: true })
  rmSync(join(fixtureRoot, 'config/product/coverage-order.txt'))
  checked(bun('install', '--lockfile-only', '--offline'))
  commit('Remove the Kit declarations')
  delete env.GITHUB_EVENT_NAME
  delete env.GITHUB_EVENT_PATH

  // Enrollment is independent of script-driven task and coverage discovery.
  put('apps/notes/README.txt', 'A directory without a manifest is not an App.\n')
  put('config/product/coverage-order.txt', `lower ${app}\n`)
  workspace(app, { 'test:coverage': coverage })
  commit('Product without typecheck')
  failed(core(), /apps\/product-fixture.*non-empty typecheck script/)
  workspace(app, { typecheck })
  failed(gate(), /apps\/product-fixture.*non-empty test:coverage script/)
  workspace(app, { typecheck, 'test:coverage': '   ' })
  failed(gate('--coverage-plan'), /apps\/product-fixture.*non-empty test:coverage script/)
  workspace(app, { typecheck, 'test:coverage': coverage })
  manifest(['packages/*'])
  failed(gate('--coverage-plan'), /apps\/product-fixture.*outside root workspace discovery/)
  manifest()

  // The full bar still validates tiers in the actual Coverage runner.
  put('config/product/coverage-order.txt', '')
  failed(gate('--coverage-plan'), /apps\/product-fixture.*no risk tier/)
  put('config/product/coverage-order.txt', `lower ${app}\n`)

  // Root core really invokes TypeScript for the enrolled App.
  source(app, 'export const value: number = "wrong type"\n')
  checked(bun('install', '--lockfile-only', '--offline'))
  commit('Product with a compile error')
  failed(core(), /apps-product-fixture:typecheck[\s\S]*error TS2322/)
  rmSync(coreReceipt)

  // Root Coverage runs the App's real Vitest suite and collects reports.
  source(app, 'export const value: number = 1\n')
  put(
    `${app}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: { maxWorkers: 1, coverage: makeCoverage('product-fixture', { lines: 100 }) } }
`,
  )
  // ADR-0027 D7: Vitest comes from core; its coverage provider comes from the root install.
  linkModules(join(repo, 'packages/core/node_modules'), join(fixtureRoot, app, 'node_modules'))
  put(
    `${app}/src/value.test.ts`,
    `import { expect, test } from 'vitest'
import { value } from './value'
test('fixture value', () => expect(value).toBe(2))
`,
  )
  commit('Product with a failing suite')
  failed(
    shard(),
    /coverage: product-fixture \(apps\/product-fixture\)[\s\S]*AssertionError: expected 1 to be 2/,
  )
  rmSync(coverageReceipt)

  // The PR checkout is a merge with trusted base/head as parents, changing only the App.
  mergePullRequest('product-change', () => {
    put(`${app}/src/value.ts`, 'export const value: number = 2\n')
  })

  assert.deepEqual(JSON.parse(checked(gate('--coverage-plan'))), [
    { id: 'coverage-1', workspaces: [app] },
  ])
  assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [])
  assert.match(checked(core()), /apps-product-fixture:typecheck/)
  assert.match(
    checked(shard()),
    /coverage: product-fixture \(apps\/product-fixture\)[\s\S]*✓ product-fixture/,
  )
  const summary = JSON.parse(
    readFileSync(join(fixtureRoot, 'coverage/product-fixture/coverage-summary.json'), 'utf8'),
  )
  assert.equal(summary.total.lines.pct, 100)
  assert.match(checked(joinReceipts()), /full Root passed by current-run join/)
  failed(joinReceipts('skipped'), /coverage producer did not succeed: skipped/)
  rmSync(coverageReceipt)
  failed(joinReceipts(), /coverage receipts missing.*apps\/product-fixture/)
  rmSync(coreReceipt)

  // A configured floor is still enforced by native Vitest, not just discovered by Root.
  put(`${app}/src/uncovered.ts`, 'export const uncovered = 1\n')
  commit('Product misses the configured floor')
  failed(shard(), /Coverage for lines .* does not meet global threshold \(100%\)/)
  rmSync(coverageReceipt)
  rmSync(join(fixtureRoot, app, 'src/uncovered.ts'))

  // listTags reports success without running this deliberately failing test.
  put(
    `${app}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: {
  listTags: true,
  tags: [{ name: 'fixture' }],
  coverage: makeCoverage('product-fixture', { lines: 100 }),
} }
`,
  )
  source(app, 'export const value: number = 1\n')
  commit('Product config lists tags instead of running suites')
  const listedTags = shard()
  const tagsReceipt = JSON.parse(readFileSync(coverageReceipt, 'utf8'))
  rmSync(coverageReceipt)
  source(app, 'export const value: number = 2\n')

  // A branch floor with zero branches does not measure this straight-line App.
  configureCoverage(', { branches: 100 }')
  commit('Product floor measures no branches')
  const ordinaryVacuous = shard()
  const ordinaryReceipt = JSON.parse(readFileSync(coverageReceipt, 'utf8'))
  rmSync(coverageReceipt)

  // A passing suite cannot earn a complete receipt with absent or zero floors.
  for (const floor of ['', ', { lines: 0, branches: 0, functions: 0, statements: 0 }']) {
    configureCoverage(floor)
    commit('Product lacks a positive floor')
    failed(shard(), /apps\/product-fixture.*coverage floor/)
    const receipt = JSON.parse(readFileSync(coverageReceipt, 'utf8'))
    assert.equal(receipt.complete, false)
    rmSync(coverageReceipt)
  }

  configureCoverage(', { branches: 100 }')

  // Short parts still produce native blobs; the final merge enforces the floor.
  delete env.GITHUB_EVENT_NAME
  delete env.GITHUB_EVENT_PATH
  put('config/product/coverage-partitions.txt', `${app} 2\n`)
  put(
    `${app}/src/another.test.ts`,
    `import { expect, test } from 'vitest'
import { value } from './value'
test('second fixture value', () => expect(value).toBe(2))
`,
  )
  const summaryFile = 'coverage/product-fixture/coverage-summary.json'
  function partitionedCoverage(message: string, priorSummary?: string) {
    commit(message)
    const raw = join(fixtureRoot, 'raw')
    mkdirSync(raw)
    try {
      for (const index of [1, 2]) {
        const part = join(raw, `coverage-raw-12345-1-apps__product-fixture-${index}-of-2`)
        checked(gate('--ci-coverage-part', app, `${index}/2`, '--raw', part))
      }
      if (priorSummary) put(summaryFile, priorSummary)
      return gate('--ci-coverage-merge', app, '--raw', raw, '--receipt', coverageReceipt)
    } finally {
      rmSync(raw, { recursive: true, force: true })
    }
  }
  const mergedVacuous = partitionedCoverage(
    'Partition Product with a floor that measures no branches',
  )
  assert.deepEqual(
    [listedTags.status, ordinaryVacuous.status, mergedVacuous.status],
    [1, 1, 1],
    `${listedTags.stdout}\n${ordinaryVacuous.stdout}\n${mergedVacuous.stdout}`,
  )
  failed(listedTags, /AssertionError: expected 1 to be 2/)
  assert.equal(tagsReceipt.complete, false)
  failed(ordinaryVacuous, /apps\/product-fixture.*coverage floor.*measured/)
  assert.equal(ordinaryReceipt.complete, false)
  failed(mergedVacuous, /apps\/product-fixture.*coverage floor.*measured/)
  assert.equal(existsSync(coverageReceipt), false)

  configureCoverage(', { lines: 100 }')
  checked(partitionedCoverage('Partition Product under a measured line floor'))
  assert.equal(JSON.parse(readFileSync(coverageReceipt, 'utf8')).complete, true)
  rmSync(coverageReceipt)

  // Partitioning the Product App should leave no overloaded ordinary group on a full selection.
  // Model slow runner timings, reserving 90 s of the DAG for setup, artifacts, and the join.
  const slowSeconds: Record<string, number> = {
    'apps/example-api': 140,
    'apps/example-web': 110,
    'packages/auth': 70,
    'packages/ui': 40,
    'packages/mcp': 30,
  }
  const ordinaryPlan = JSON.parse(checked(gate('--coverage-plan'))) as { workspaces: string[] }[]
  assert.ok(ordinaryPlan.length <= 3, 'the full Kit bar must fit in three ordinary jobs')
  for (const { workspaces } of ordinaryPlan) {
    const seconds = workspaces.reduce((sum, ws) => sum + (slowSeconds[ws] ?? 4), 0)
    assert.ok(seconds <= 210, `ordinary group leaves no DAG headroom: ${seconds} s`)
  }

  // The actual Product loader and both planners share the declaration bounds.
  for (const count of [2, 4, 5, 6, 7, 8]) {
    put('config/product/coverage-partitions.txt', `${app} ${count}\n`)
    const groups = JSON.parse(checked(gate('--coverage-plan'))) as { workspaces: string[] }[]
    assert.ok(groups.every(({ workspaces }) => !workspaces.includes(app)))
    assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [
      {
        id: 'apps__product-fixture',
        workspace: app,
        count,
        indices: Array.from({ length: count }, (_, index) => index + 1),
      },
    ])
  }
  for (const count of [1, 9]) {
    put('config/product/coverage-partitions.txt', `${app} ${count}\n`)
    for (const flag of ['--coverage-plan', '--coverage-parts-plan'])
      failed(gate(flag), new RegExp(`invalid, duplicate, or stale partition: ${app} ${count}`))
  }

  // One selected Product PR runs eight real Vitest parts, the maximum, and joins their native
  // merge with Core. Every added file holds two tests, so a lost or doubled file changes counts.
  put('config/product/coverage-partitions.txt', `${app} 8\n`)
  commit('Partition Product eight ways')
  mergePullRequest('eight-part-coverage', () => {
    for (let index = 3; index <= 8; index++)
      put(
        `${app}/src/part-${index}.test.ts`,
        `import { expect, test } from 'vitest'\nimport { value } from './value'\ntest('fixture ${index}', () => expect(value).toBe(2))\ntest('fixture ${index} again', () => expect(value + ${index}).toBe(${index + 2}))\n`,
      )
  })
  assert.deepEqual(JSON.parse(checked(gate('--coverage-plan'))), [])
  assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [
    { id: 'apps__product-fixture', workspace: app, count: 8, indices: [1, 2, 3, 4, 5, 6, 7, 8] },
  ])
  checked(core())
  checked(
    spawnSync(process.execPath, [...gateFlags, 'run', 'test:coverage'], {
      cwd: fixtureRoot,
      env: { ...env, COVERAGE_ONLY: app },
      encoding: 'utf8',
    }),
  )
  const monolithic = JSON.parse(readFileSync(join(fixtureRoot, summaryFile), 'utf8'))
  // Native Vitest reports, monolithic and merged from the part blobs, give the test inventory.
  const testReport = (name: string, ...args: string[]) => {
    const output = join(fixtureRoot, `${name}.json`)
    checked(
      spawnSync(
        'bunx',
        ['vitest', 'run', ...args, '--reporter=json', `--outputFile.json=${output}`],
        {
          cwd: join(fixtureRoot, app),
          env,
          encoding: 'utf8',
        },
      ),
    )
    const report = JSON.parse(readFileSync(output, 'utf8'))
    rmSync(output)
    return {
      total: report.numTotalTests,
      passed: report.numPassedTests,
      tests: report.testResults
        .flatMap((file: { assertionResults: { fullName: string }[] }) =>
          file.assertionResults.map(({ fullName }) => fullName),
        )
        .sort(),
    }
  }
  const nativeTests = testReport('monolithic-tests')
  assert.equal(nativeTests.total, 14)
  const raw = join(fixtureRoot, 'raw')
  const aside = join(fixtureRoot, 'raw-aside')
  const blobs = join(fixtureRoot, 'raw-blobs')
  // Seven and eight parts each run, measure, merge and join; the eight-part run, the maximum,
  // also proves that incomplete or mismatched evidence cannot pass.
  for (const count of [7, 8]) {
    put('config/product/coverage-partitions.txt', `${app} ${count}\n`)
    mkdirSync(raw)
    mkdirSync(blobs)
    try {
      const directories = Array.from({ length: count }, (_, index) =>
        join(raw, `coverage-raw-12345-1-apps__product-fixture-${index + 1}-of-${count}`),
      )
      for (const [index, dir] of directories.entries()) {
        const part = `${index + 1}-${count}`
        checked(gate('--ci-coverage-part', app, `${index + 1}/${count}`, '--raw', dir))
        copyFileSync(join(dir, `blob-${part}.json`), join(blobs, `blob-${index + 1}.json`))
      }
      // The discovered inventory appears exactly once across the parts.
      const weights = weightsFromBlobs(app, directories)
      assert.deepEqual(Object.keys(weights).sort(), [
        'src/another.test.ts',
        'src/part-3.test.ts',
        'src/part-4.test.ts',
        'src/part-5.test.ts',
        'src/part-6.test.ts',
        'src/part-7.test.ts',
        'src/part-8.test.ts',
        'src/value.test.ts',
      ])
      assert.deepEqual(testReport(`merged-tests-${count}`, `--merge-reports=${blobs}`), nativeTests)

      if (count === 8) {
        assert.throws(() => weightsFromBlobs(app, directories.slice(0, 7)), /incomplete part set/)
        assert.throws(
          () => weightsFromBlobs(app, [...directories, directories[0]]),
          /duplicate part/,
        )
        // Missing or extra RAW evidence writes no receipt.
        renameSync(directories[7], aside)
        failed(
          gate('--ci-coverage-merge', app, '--raw', raw, '--receipt', coverageReceipt),
          /raw artifact inventory mismatch/,
        )
        renameSync(aside, directories[7])
        const stale = join(raw, 'coverage-raw-12345-1-apps__product-fixture-1-of-7')
        cpSync(directories[0], stale, { recursive: true })
        failed(
          gate('--ci-coverage-merge', app, '--raw', raw, '--receipt', coverageReceipt),
          /raw artifact inventory mismatch/,
        )
        rmSync(stale, { recursive: true })
        assert.equal(existsSync(coverageReceipt), false)
      }

      rmSync(join(fixtureRoot, summaryFile))
      checked(gate('--ci-coverage-merge', app, '--raw', raw, '--receipt', coverageReceipt))
      assert.deepEqual(JSON.parse(readFileSync(join(fixtureRoot, summaryFile), 'utf8')), monolithic)
      const receiptText = readFileSync(coverageReceipt, 'utf8')
      const receipt = JSON.parse(receiptText)
      assert.equal(receipt.complete, true)
      const digests = directories.map((dir, index) =>
        createHash('sha256')
          .update(readFileSync(join(dir, `blob-${index + 1}-${count}.json`)))
          .digest('hex'),
      )
      assert.deepEqual(receipt.partition, { count, blobs: digests })
      assert.match(
        checked(joinReceipts('skipped', 'success')),
        /full Root passed by current-run join/,
      )

      if (count === 8) {
        // The join takes only one complete receipt carrying the declared count and every digest.
        for (const partition of [
          { count: 7, blobs: digests.slice(0, 7) },
          { count: 8, blobs: digests.slice(0, 7) },
          { count: 8, blobs: [...digests, digests[0]] },
        ]) {
          writeFileSync(coverageReceipt, `${JSON.stringify({ ...receipt, partition })}\n`)
          failed(joinReceipts('skipped', 'success'), /coverage receipt partition mode mismatch/)
        }
        writeFileSync(coverageReceipt, receiptText)
        for (const result of ['cancelled', 'failure', 'skipped'])
          failed(
            joinReceipts('skipped', result),
            new RegExp(`coverage partitions producer did not succeed: ${result}`),
          )
        rmSync(coverageReceipt)
        failed(
          joinReceipts('skipped', 'success'),
          /coverage receipts missing.*apps\/product-fixture/,
        )
      }
    } finally {
      for (const dir of [raw, aside, blobs]) rmSync(dir, { recursive: true, force: true })
      rmSync(coverageReceipt, { force: true })
    }
  }

  // Each real part rejects a declaration larger than Vitest's discovered file count.
  const removedTests = [6, 7, 8].map((index) => {
    const path = `${app}/src/part-${index}.test.ts`
    const text = readFileSync(join(fixtureRoot, path), 'utf8')
    rmSync(join(fixtureRoot, path))
    return { path, text }
  })
  const boundaryRaw = join(fixtureRoot, 'boundary-raw')
  try {
    for (const [offset, count] of [6, 7, 8].entries()) {
      put('config/product/coverage-partitions.txt', `# partition boundary\n${app} ${count}\n`)
      // A refused part late in its job warns toward the count discovery accepts, never higher.
      env.COVERAGE_PART_STARTED_AT = `${Math.floor(Date.now() / 1000) - 230}`
      env.COVERAGE_PART_TIMEOUT_MINUTES = '5'
      const refused = gate('--ci-coverage-part', app, `1/${count}`, '--raw', boundaryRaw)
      delete env.COVERAGE_PART_STARTED_AT
      delete env.COVERAGE_PART_TIMEOUT_MINUTES
      failed(
        refused,
        new RegExp(
          `config/product/coverage-partitions\\.txt:2: ${app} declares ${count} coverage parts but Vitest discovered ${count - 1} test files`,
        ),
      )
      assert.match(
        refused.stdout,
        new RegExp(`refused this declaration for its discovered test files \\(${count - 1}\\)`),
      )
      assert.doesNotMatch(refused.stdout, /Raise the declared count|Lower the declared count/)
      assert.equal(existsSync(boundaryRaw), false)
      assert.equal(existsSync(coverageReceipt), false)
      put(removedTests[offset].path, removedTests[offset].text)
    }

    // Nine discovered files are accepted for eight parts, including a real blob.
    const extraTest = `${app}/src/part-9.test.ts`
    put(extraTest, removedTests[2].text)
    try {
      checked(gate('--ci-coverage-part', app, '1/8', '--raw', boundaryRaw))
      assert.equal(existsSync(join(boundaryRaw, 'blob-1-8.json')), true)
      assert.equal(existsSync(join(boundaryRaw, 'part-1-8.json')), true)
    } finally {
      rmSync(join(fixtureRoot, extraTest))
    }
  } finally {
    for (const { path, text } of removedTests) put(path, text)
    rmSync(boundaryRaw, { recursive: true, force: true })
  }

  delete env.GITHUB_EVENT_NAME
  delete env.GITHUB_EVENT_PATH
  put('config/product/coverage-partitions.txt', `${app} 2\n`)

  // Seed the native summary from the previous successful merge, not a fresh report.
  const priorSummary = readFileSync(join(fixtureRoot, summaryFile), 'utf8')
  configureCoverage(', { lines: 100 }', "clean: false, reporter: ['text']")
  failed(
    partitionedCoverage('Partition Product without a fresh json summary', priorSummary),
    /apps\/product-fixture.*did not produce a native coverage summary/,
  )
  assert.equal(existsSync(coverageReceipt), false)

  // Blob replay may prove a declared partition merge, never an ordinary current-head run.
  put('config/product/coverage-partitions.txt', '')
  configureCoverage(', { lines: 100 }')
  const replay = join(fixtureRoot, 'receipts/prior-blob')
  mkdirSync(replay)
  checked(
    spawnSync(
      'bunx',
      ['vitest', 'run', '--coverage', '--reporter=blob', `--outputFile.blob=${replay}/passed.json`],
      { cwd: join(fixtureRoot, app), env, encoding: 'utf8' },
    ),
  )
  source(app, 'export const value: number = 1\n')
  put(
    `${app}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: {
  maxWorkers: 1,
  mergeReports: ${JSON.stringify(replay)},
  coverage: makeCoverage('product-fixture', { lines: 100 }),
} }
`,
  )
  commit('Product tries to replay successful tests instead of running current tests')
  failed(shard(), /AssertionError: expected 1 to be 2/)
  assert.equal(JSON.parse(readFileSync(coverageReceipt, 'utf8')).complete, false)

  // Omitting example-api does not require a replacement partition.
  json('config/product/inheritance.json', { upstreamCommit: inherited })
  json(OMISSION_FILE, { version: 1, apps: ['example-api'] })
  rmSync(join(fixtureRoot, kitApp), { recursive: true })
  put('config/product/coverage-partitions.txt', '# No Product partition\n')
  commit('Omit example-api without a Product partition')
  assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [])
  put('config/product/coverage-partitions.txt', `${app} 2\n`)
  commit('Partition the Product App instead of example-api')
  assert.deepEqual(JSON.parse(checked(gate('--coverage-parts-plan'))), [
    { id: 'apps__product-fixture', workspace: app, count: 2, indices: [1, 2] },
  ])
  console.log('product-root-gate: Kit and Product App coverage and enrollment fixtures passed')
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true })
}

// A local Product gate retains core work but runs coverage only for the Product App.
const localRoot = mkdtempSync(join(tmpdir(), 'product-local-gate-'))
try {
  const { workspace, source, put, json, commit, bun, gate, git, env } = setup(localRoot)
  delete env.GITHUB_ACTIONS
  git('remote', 'add', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  env.COVERAGE_LIST_KIT = '1'
  const kitWorkspaces = checked(bun('run', 'scripts/kit/test-coverage.ts')).split('\n')
  delete env.COVERAGE_LIST_KIT
  for (const path of kitWorkspaces) {
    source(path, 'export const value: number = 1\n')
    linkModules(join(repo, 'packages/core/node_modules'), join(localRoot, path, 'node_modules'))
    put(
      `${path}/vitest.config.mts`,
      `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: { maxWorkers: 1, coverage: makeCoverage('${path.replace('/', '-')}', { lines: 100 }) } }
`,
    )
    put(
      `${path}/src/value.test.ts`,
      `import { expect, test } from 'vitest'
import { value } from './value'
test('value', () => expect(value).toBe(1))
`,
    )
  }
  checked(bun('install', '--lockfile-only', '--offline'))
  const kit = commit('Kit baseline')
  const kitUpdate = Buffer.from(
    `refs/heads/feature ${kit} refs/heads/feature ${'0'.repeat(40)}`,
  ).toString('base64')
  const kitResult = checked(gate('--local-pre-push', 'origin', kitUpdate))
  assert.match(kitResult, /local pre-push coverage: full bar \(Kit mode\)/)
  assert.match(kitResult, /coverage: example-api \(apps\/example-api\)/)
  assert.match(kitResult, /coverage: core \(packages\/core\)/)
  git('remote', 'set-url', 'origin', 'https://github.com/example/product.git')
  json('config/product/inheritance.json', { upstreamCommit: kit })
  json('config/product/zero-edit-exceptions.json', { version: 1, exceptions: [] })
  put('config/product/coverage-order.txt', `lower ${app}\n`)
  workspace(app, { typecheck, 'test:coverage': coverage })
  source(app, 'export const value: number = 1\n')
  put(
    `${app}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: { maxWorkers: 1, coverage: makeCoverage('product-fixture', { lines: 100 }) } }
`,
  )
  linkModules(join(repo, 'packages/core/node_modules'), join(localRoot, app, 'node_modules'))
  put(
    `${app}/src/value.test.ts`,
    `import { expect, test } from 'vitest'
import { value } from './value'
test('value', () => expect(value).toBe(1))
`,
  )
  const other = 'apps/product-other'
  const shared = 'apps/product-shared'
  put('config/product/coverage-order.txt', `lower ${app}\nlower ${other}\nlower ${shared}\n`)
  json(`${app}/package.json`, {
    name: 'apps-product-fixture',
    private: true,
    dependencies: { 'apps-product-shared': 'workspace:*' },
    scripts: { typecheck, 'test:coverage': coverage },
  })
  workspace(other, { typecheck, 'test:coverage': coverage })
  source(other, 'export const value: number = 1\n')
  put(
    `${other}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: { maxWorkers: 1, coverage: makeCoverage('product-other', { lines: 100 }) } }
`,
  )
  linkModules(join(repo, 'packages/core/node_modules'), join(localRoot, other, 'node_modules'))
  put(
    `${other}/src/value.test.ts`,
    `import { expect, test } from 'vitest'
import { value } from './value'
test('value', () => expect(value).toBe(1))
`,
  )
  workspace(shared, { typecheck, 'test:coverage': coverage })
  source(shared, 'export const value: number = 1\n')
  put(
    `${shared}/vitest.config.mts`,
    `import { makeCoverage } from '../../packages/config/vitest-coverage.mts'
export default { test: { maxWorkers: 1, coverage: makeCoverage('product-shared', { lines: 100 }) } }
`,
  )
  linkModules(join(repo, 'packages/core/node_modules'), join(localRoot, shared, 'node_modules'))
  put(
    `${shared}/src/value.test.ts`,
    `import { expect, test } from 'vitest'
import { value } from './value'
test('value', () => expect(value).toBe(1))
`,
  )
  checked(bun('install', '--lockfile-only', '--offline'))
  const baseline = commit('Product baseline')
  git('update-ref', 'refs/remotes/origin/main', baseline)
  put(`${app}/src/extra.txt`, 'Product change\n')
  const head = commit('Product change')
  const updates = `refs/heads/feature ${head} refs/heads/feature ${'0'.repeat(40)}`
  const encoded = Buffer.from(updates).toString('base64')
  env.COVERAGE_ONLY = app
  failed(gate('--local-pre-push', 'origin', encoded), /narrowed coverage cannot execute/)
  delete env.COVERAGE_ONLY
  env.COVERAGE_CHANGED_BASE = baseline
  failed(gate('--local-pre-push', 'origin', encoded), /changed-only coverage cannot execute/)
  delete env.COVERAGE_CHANGED_BASE
  failed(
    gate('--local-pre-push', '--coverage-plan', encoded),
    /invalid or ambiguous local pre-push/,
  )
  const result = checked(gate('--local-pre-push', 'origin', encoded))
  assert.match(result, /local pre-push coverage: Product workspaces only \(1\//)
  assert.match(result, /root-gate: running typecheck/)
  assert.match(result, /coverage: product-fixture \(apps\/product-fixture\)/)
  assert.doesNotMatch(result, /coverage: product-other \(apps\/product-other\)/)
  assert.doesNotMatch(result, /coverage: product-shared \(apps\/product-shared\)/)
  assert.doesNotMatch(result, /coverage: example-api \(apps\/example-api\)/)

  // Editing a shared Product App selects it and its dependent Product App, skipping unrelated Apps
  git('switch', '-qc', 'shared-change', baseline)
  put(`${shared}/src/extra.txt`, 'Shared change\n')
  const sharedHead = commit('Shared Product change')
  const sharedEncoded = Buffer.from(
    `refs/heads/shared-change ${sharedHead} refs/heads/shared-change ${'0'.repeat(40)}`,
  ).toString('base64')
  const sharedResult = checked(gate('--local-pre-push', 'origin', sharedEncoded))
  assert.match(sharedResult, /local pre-push coverage: Product workspaces only \(2\//)
  assert.match(sharedResult, /coverage: product-fixture \(apps\/product-fixture\)/)
  assert.match(sharedResult, /coverage: product-shared \(apps\/product-shared\)/)
  assert.doesNotMatch(sharedResult, /coverage: product-other \(apps\/product-other\)/)
  assert.doesNotMatch(sharedResult, /coverage: example-api \(apps\/example-api\)/)

  // Editing a non-App Product path falls back to all Product Apps (still skipping Kit)
  put('docs/product/notes.md', 'Product notes\n')
  const docsHead = commit('Product docs change')
  const docsEncoded = Buffer.from(
    `refs/heads/shared-change ${docsHead} refs/heads/shared-change ${'0'.repeat(40)}`,
  ).toString('base64')
  const docsResult = checked(gate('--local-pre-push', 'origin', docsEncoded))
  assert.match(docsResult, /local pre-push coverage: Product workspaces only \(3\//)
  assert.match(docsResult, /all Product Apps: non-App Product path: docs\/product\/notes\.md/)
  assert.match(docsResult, /coverage: product-fixture \(apps\/product-fixture\)/)
  assert.match(docsResult, /coverage: product-other \(apps\/product-other\)/)
  assert.match(docsResult, /coverage: product-shared \(apps\/product-shared\)/)
  assert.doesNotMatch(docsResult, /coverage: example-api \(apps\/example-api\)/)
} finally {
  rmSync(localRoot, { recursive: true, force: true })
}
