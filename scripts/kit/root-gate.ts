import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { lockProvenanceRefusal } from './check-lock-provenance'
import { loadKitApps } from './lib/kit-apps.ts'
import {
  downloadedEntries,
  type ReceiptIdentity,
  readReceipt,
  rerunGuidance,
} from './lib/root-gate-receipt'
import { commandInert } from './lib/workflow-log.ts'
import { resolveTreeIdentity } from './resolve-tree-identity.ts'
import {
  committedPaths,
  hasAppManifestAt,
  keepsFullSelection,
  productOwnedPath,
  pullRequestCheckout,
} from './root-gate-ci-context'
import { packCoverage } from './root-gate-coverage'
import { kitAppPrefixes, productAppWorkspaces } from './root-gate-enrollment'
import {
  type CoverageSelection,
  coverageReceiptName,
  joinShards,
  selection,
  validateCoverageProducers,
  validateReceipt,
} from './root-gate-join'
import { type LocalCoverageSelection, localCoverageSelection } from './root-gate-local-selection'
import { mergeParts, partitionProof, runPart } from './root-gate-parts'
import { productContractToolingTasks, productPushToolingTasks } from './root-gate-product-probes'
import { bunfigRefusal, gateEnv, gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'
import { type Outcome, type Result, runFull, runTogether, taskEnd } from './root-gate-tasks'
import { joinTooling, localTogether, runToolingShard } from './root-gate-tooling'
import { resolveToolingScope, toolingPlanFields } from './root-gate-tooling-scope'

const root = resolve(import.meta.dirname, '../..')
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
function fail(message: string): never {
  throw new Error(message)
}
type Group = 'core' | 'coverage'

function recipe(args: string[]) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts?: Record<string, unknown>
  }
  const scripts = manifest.scripts ?? {}
  const candidates = ['validate:full', 'validate:tooling'].flatMap((name) => {
    const source = scripts[name]
    if (typeof source !== 'string') return []
    const tasks = recipeTasks(source)
    return tasks.length > 0 && JSON.stringify(args.slice(0, tasks.length)) === JSON.stringify(tasks)
      ? [{ name, source }]
      : []
  })
  if (candidates.length !== 1) fail('arguments differ from canonical recipe')
  const { name, source } = candidates[0]
  const tasks = recipeTasks(source as string)
  if (
    source !== `${rootGateLaunch} ${tasks.join(' ')}` ||
    !tasks.every((task) => /^[A-Za-z0-9_:-]+$/.test(task))
  )
    fail(`malformed canonical recipe: ${name} must be "${rootGateLaunch} <task>..."`)
  if (
    new Set(tasks).size !== tasks.length ||
    tasks.filter((task) => task === 'test:coverage').length !==
      (name === 'validate:full' ? 1 : 0) ||
    tasks.includes('validate:full') ||
    tasks.includes('validate:tooling')
  )
    fail('duplicate tasks or invalid coverage')
  for (const task of tasks)
    if (typeof scripts[task] !== 'string' || !scripts[task]) fail(`missing script: ${task}`)
  const dropped = productContractToolingTasks.filter((task) => !tasks.includes(task))
  if (name === 'validate:tooling' && dropped.length)
    fail(`validate:tooling must run every Product contract task; missing: ${dropped.join(', ')}`)
  return {
    name,
    tasks,
    recipeHash: hash(source as string),
    runnerHash: hash(
      [
        'root-gate.ts',
        'check-lock-provenance.ts',
        'check-release-age-excludes.ts',
        'lib/jsonc-strict.ts',
        'lib/kit-apps.ts',
        'lib/root-gate-receipt.ts',
        'lib/tooling-shards.ts',
        'lib/workflow-log.ts',
        'lib/checkout-ls-files.ts',
        'lib/checkout-integrity.ts',
        'resolve-tree-identity.ts',
        ...readdirSync(join(import.meta.dirname, 'lock-provenance'))
          .filter((name) => name.endsWith('.ts'))
          .sort()
          .map((name) => `lock-provenance/${name}`),
        ...readdirSync(import.meta.dirname)
          .filter((name) => /^root-gate-.*\.ts$/.test(name) && !name.endsWith('.test.ts'))
          .sort(),
      ]
        .map((name) => `${name}\0${hash(readFileSync(join(import.meta.dirname, name)))}`)
        .join('\n'),
    ),
  }
}

function identity(recipeHash: string, runnerHash: string): ReceiptIdentity {
  const repository = process.env.GITHUB_REPOSITORY ?? ''
  const runId = process.env.GITHUB_RUN_ID ?? ''
  const runAttempt = process.env.GITHUB_RUN_ATTEMPT ?? ''
  if (
    !(
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
      /^[1-9][0-9]*$/.test(runId) &&
      /^[1-9][0-9]*$/.test(runAttempt)
    )
  )
    fail('missing or malformed CI identity')
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  const checkoutSha = git.stdout?.trim() ?? ''
  if (
    git.status !== 0 ||
    !/^[a-f0-9]{40}$/.test(checkoutSha) ||
    process.env.GITHUB_SHA !== checkoutSha
  )
    fail('checkout SHA does not match CI identity')
  return { repository, checkoutSha, runId, runAttempt, recipeHash, runnerHash }
}

let localProductCoverage: string[] = []
function bindCoverage(tasks: string[], shard?: string) {
  if (!tasks.includes('test:coverage')) return
  if (
    process.env.COVERAGE_LIST_ONLY === '1' ||
    process.env.COVERAGE_LIST_KIT === '1' ||
    process.env.COVERAGE_LIST_PARTS === '1' ||
    process.env.COVERAGE_PART ||
    process.env.COVERAGE_BLOB
  ) {
    fail('coverage listing mode cannot execute the Root gate')
  }
  if (process.env.COVERAGE_CHANGED_BASE) {
    fail('changed-only coverage cannot execute the Root gate')
  }
  if (shard) {
    if (process.env.COVERAGE_ONLY && process.env.COVERAGE_ONLY !== shard) {
      fail('COVERAGE_ONLY does not match the coverage shard')
    }
    process.env.COVERAGE_ONLY = shard
    return
  }
  if (process.env.COVERAGE_ONLY) fail('narrowed coverage cannot execute the Root gate')
}

function run(tasks: string[], shard?: string): Outcome {
  bindCoverage(tasks, shard)
  const results: Result[] = []
  for (const task of tasks) {
    console.log(`root-gate: running ${task}`)
    const started = performance.now()
    const env = gateEnv()
    if (task === 'test:coverage' && localProductCoverage.length)
      env.COVERAGE_ONLY = localProductCoverage.join(',')
    const child = spawnSync(process.execPath, [...gateFlags, 'run', task], {
      cwd: root,
      env,
      stdio: 'inherit',
    })
    const end = taskEnd(task, started, child.status, !!child.error || !!child.signal)
    results.push(end.result)
    console.log(end.record)
    if (end.failed) return { results, code: end.result.exitCode || 1 }
  }
  return { results, code: 0 }
}

function together(tasks: string[], limit: number) {
  bindCoverage(tasks)
  return runTogether(root, tasks, limit)
}
function listedCoverage(): string[] {
  const env: NodeJS.ProcessEnv = gateEnv({ ...process.env, COVERAGE_LIST_ONLY: '1' })
  delete env.COVERAGE_LIST_PARTS
  delete env.COVERAGE_LIST_KIT
  delete env.COVERAGE_CHANGED_BASE
  delete env.COVERAGE_ONLY
  const listed = spawnSync(
    process.execPath,
    [...gateFlags, 'run', 'scripts/kit/test-coverage.ts'],
    {
      cwd: root,
      env,
      encoding: 'utf8',
    },
  )
  if (listed.status !== 0) {
    if (listed.stderr) process.stderr.write(`${commandInert(listed.stderr)}\n`)
    fail('cannot list coverage workspaces')
  }
  const output = listed.stdout ?? ''
  const workspaces = (output.endsWith('\n') ? output.slice(0, -1) : output).split('\n')
  for (const workspace of workspaces) coverageReceiptName(workspace)
  if (new Set(workspaces).size !== workspaces.length) fail('duplicate coverage workspace')
  return workspaces
}

function listedPartitions(): Map<string, number> {
  const env: NodeJS.ProcessEnv = gateEnv({ ...process.env, COVERAGE_LIST_PARTS: '1' })
  delete env.COVERAGE_LIST_ONLY
  delete env.COVERAGE_LIST_KIT
  delete env.COVERAGE_CHANGED_BASE
  delete env.COVERAGE_ONLY
  const result = spawnSync(
    process.execPath,
    [...gateFlags, 'run', 'scripts/kit/test-coverage.ts'],
    {
      cwd: root,
      env,
      encoding: 'utf8',
    },
  )
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(`${commandInert(result.stderr)}\n`)
    fail('cannot list coverage partitions')
  }
  const parts = new Map<string, number>()
  for (const line of (result.stdout ?? '').trim().split('\n').filter(Boolean)) {
    const match = /^(apps\/[A-Za-z0-9._-]+) ([2-8])$/.exec(line)
    if (!match || parts.has(match[1])) fail('invalid coverage partition listing')
    coverageReceiptName(match[1])
    parts.set(match[1], Number(match[2]))
  }
  return parts
}

let partitionSnapshot: Map<string, number> | undefined
function coveragePartitions(): Map<string, number> {
  if (!partitionSnapshot) partitionSnapshot = listedPartitions()
  return partitionSnapshot
}

function enforceCoverageEnrollment(productApps: string[], bar: string[]) {
  for (const workspace of productApps) {
    if (!bar.includes(workspace)) fail(`${workspace} is missing from the Coverage bar`)
  }
}

function productPathsOnly(paths: string[], apps: Set<string>, base: string): boolean {
  if (paths.length === 0) return false
  const kitApps = kitAppPrefixes(root)
  const priorApps = new Map<string, boolean>()
  // A deleted App still owned its paths at the base. A random apps/ directory did not.
  const isProductApp = (workspace: string) => {
    if (apps.has(workspace)) return true
    const owned = priorApps.get(workspace) ?? hasAppManifestAt(root, base, workspace)
    priorApps.set(workspace, owned)
    return owned
  }
  return paths.every((path) => productOwnedPath(path, kitApps, isProductApp))
}

function coverageSelection(productApps: string[]): CoverageSelection {
  const bar = listedCoverage()
  enforceCoverageEnrollment(productApps, bar)
  const partitions = coveragePartitions()
  for (const workspace of partitions.keys()) {
    if (!bar.includes(workspace)) fail(`partition outside coverage bar: ${workspace}`)
  }

  const pr = pullRequestCheckout(root)
  if (pr && !pr.baseAdvanced && !keepsFullSelection(root, pr.base, pr.checkout)) {
    const paths = committedPaths(root, pr.base, pr.checkout)
    const enrolled = new Set(productApps)
    if (productPathsOnly(paths, enrolled, pr.base)) {
      return {
        workspaces: bar.filter((workspace) => enrolled.has(workspace)),
        partitions,
        pr: true,
      }
    }
  }
  return { workspaces: bar, partitions, pr: !!pr }
}

function partsPlan(productApps: string[]) {
  const { workspaces, partitions } = coverageSelection(productApps)
  return workspaces.flatMap((workspace) => {
    const count = partitions.get(workspace)
    if (count === undefined) return []
    return {
      id: workspace.replace('/', '__'),
      workspace,
      count,
      indices: Array.from({ length: count }, (_, i) => i + 1),
    }
  })
}

function coveragePlan(productApps: string[]) {
  const { workspaces: bar, partitions } = coverageSelection(productApps)
  const unpartitioned = bar.filter((workspace) => !partitions.has(workspace))
  return packCoverage(unpartitioned, productApps, process.env.TREE_ROLE === 'kit')
}

function partitionRun(workspace: string, runnerHash: string, proof: boolean) {
  return proof
    ? partitionProof(workspace, runnerHash)
    : { count: coveragePartitions().get(workspace), runnerHash }
}

function joinLightPush(
  dir: string,
  coverageResult: string,
  partsResult: string,
  tasks: string[],
  expected: ReceiptIdentity,
) {
  if (
    process.env.TREE_ROLE !== 'product' ||
    process.env.TOOLING_RESULT !== 'skipped' ||
    coverageResult !== 'skipped' ||
    partsResult !== 'skipped'
  )
    fail('light push producers must be skipped')
  const entries = downloadedEntries(dir).filter((entry) => !entry.startsWith('.'))
  if (entries.length !== 1 || entries[0] !== 'root-core.json') {
    const refusal = 'light push requires exactly one Core receipt'
    fail(entries.includes('root-core.json') ? refusal : rerunGuidance(refusal, expected.runAttempt))
  }
  validateReceipt(readReceipt(join(dir, 'root-core.json'), 'core receipt'), 'core', tasks, expected)
  console.log('root-gate: light Product push Core proof passed by current-run join')
}

function joinReceipts(
  dir: string,
  status: string,
  coverageResult: string,
  partsResult: string,
  tasks: string[],
  expected: ReceiptIdentity,
  productApps: string[],
) {
  if (status !== 'success')
    fail(rerunGuidance('producer matrix did not succeed', expected.runAttempt))
  const selected = coverageSelection(productApps)
  const lightPush =
    process.env.GITHUB_ACTIONS === 'true' &&
    process.env.GITHUB_EVENT_NAME === 'push' &&
    ['refs/heads/main', 'refs/heads/staging'].includes(process.env.GITHUB_REF ?? '') &&
    resolveTreeIdentity({ root, env: gateEnv() }).mode === 'product'
  if (lightPush) {
    joinLightPush(dir, coverageResult, partsResult, tasks, expected)
    return true
  }
  validateCoverageProducers(selected, coverageResult, partsResult, expected.runAttempt)
  const entries = downloadedEntries(dir).filter((entry) => !entry.startsWith('.'))
  const shards = entries.filter((entry) => /^root-coverage-.+\.json$/.test(entry))
  if (entries.includes('root-coverage.json'))
    fail('monolithic coverage receipt cannot authorize CI coverage')
  joinShards(dir, entries, shards, tasks, expected, selected)
  return false
}

function joinOuterProof(
  dir: string,
  status: string,
  partsResult: string,
  tasks: string[],
  expected: ReceiptIdentity,
  productApps: string[],
  kitApps: { carried: string[]; omitted: string[] },
) {
  if (status !== 'success' || partsResult !== 'success')
    fail('outer proof producers did not succeed')
  if (
    resolveTreeIdentity({ root, env: gateEnv() }).mode !== 'product' ||
    kitApps.carried.length !== 0 ||
    kitApps.omitted.length === 0 ||
    productApps.length === 0
  )
    fail('outer proof join requires an all-omitted Product with Product Apps')
  const selected = coverageSelection(productApps)
  if (selected.pr) fail('outer proof join requires the full coverage selection')
  const parts = selected.workspaces.filter((workspace) => selected.partitions.has(workspace))
  if (
    parts.length === 0 ||
    parts.some((workspace) => !productApps.includes(workspace)) ||
    productApps.some((workspace) => !parts.includes(workspace)) ||
    selected.workspaces.some(
      (workspace) => !(workspace.startsWith('packages/') || parts.includes(workspace)),
    )
  )
    fail('outer proof requires partitioned Product Apps and unpartitioned Kit packages only')
  const entries = readdirSync(dir)
  const shards = entries.filter((entry) => /^root-coverage-.+\.json$/.test(entry))
  joinShards(dir, entries, shards, tasks, expected, { ...selected, workspaces: parts })
}

try {
  // The Root validates its checkout under its tasks' environment policy (gateEnv).
  const kitApps = loadKitApps(root, gateEnv())
  if (kitApps.omitted.length)
    console.error(`root-gate: omitted Kit Apps: ${commandInert(kitApps.omitted.join(', '))}`)
  const refusal = bunfigRefusal(root)
  if (refusal) fail(refusal)
  const lockRefusal = lockProvenanceRefusal(root)
  if (lockRefusal) fail(lockRefusal)
  const args = process.argv.slice(2)
  const current = recipe(args)
  const toolingSelection = () =>
    resolveToolingScope(root, resolveTreeIdentity({ root, env: gateEnv() }).mode, current.tasks)
  const provided = args.slice(0, current.tasks.length)
  if (JSON.stringify(provided) !== JSON.stringify(current.tasks))
    fail('arguments differ from canonical recipe')
  const options = args
    .slice(current.tasks.length)
    .filter((arg, index) => !(arg === '--' && index === 0))
  const local = options.includes('--local-pre-push')
  if (
    local &&
    (process.env.GITHUB_ACTIONS === 'true' ||
      current.name !== 'validate:full' ||
      options.length !== 3 ||
      options[0] !== '--local-pre-push' ||
      options.slice(1).some((option) => option.startsWith('--')))
  )
    fail('invalid or ambiguous local pre-push options')
  const validatesCore =
    local || options.length === 0 || (options[0] === '--ci-group' && options[1] === 'core')
  const plansCoverage = [
    '--coverage-plan',
    '--coverage-parts-plan',
    '--ci-join',
    '--outer-proof-join',
  ].includes(options[0])
  const productApps =
    current.name === 'validate:full' && (validatesCore || plansCoverage)
      ? productAppWorkspaces(root)
      : []
  if (current.tasks.includes('test:coverage')) coveragePartitions()
  if (validatesCore && productApps.length) enforceCoverageEnrollment(productApps, listedCoverage())
  if (options.length === 1 && options[0] === '--plan') {
    console.log(
      JSON.stringify({
        tasks: current.tasks,
        core: selection(current.tasks, 'core'),
        coverage: selection(current.tasks, 'coverage'),
        recipeHash: current.recipeHash,
        ...(current.name === 'validate:tooling' ? toolingPlanFields(toolingSelection()) : {}),
        runnerHash: current.runnerHash,
      }),
    )
  } else if (options.length === 1 && options[0] === '--coverage-plan') {
    console.log(JSON.stringify(coveragePlan(productApps)))
  } else if (options.length === 1 && options[0] === '--coverage-parts-plan') {
    console.log(JSON.stringify(partsPlan(productApps)))
  } else if (current.name === 'validate:full' && options.join(' ') === '--product-tooling') {
    // The pre-push tooling lane of a Product: it needs neither `validate:tooling` nor its selector.
    if (resolveTreeIdentity({ root, env: gateEnv() }).mode !== 'product')
      fail('--product-tooling requires a Product checkout')
    const outcome = await together([...productPushToolingTasks], localTogether)
    if (outcome.code === 0)
      console.log(`root-gate: Product tooling passed (${productPushToolingTasks.length} tasks)`)
    process.exitCode = outcome.code
  } else if (options.length === 0 || local) {
    bindCoverage(current.tasks)
    if (local) {
      const bar = listedCoverage()
      enforceCoverageEnrollment(productApps, bar)
      for (const workspace of coveragePartitions().keys())
        if (!bar.includes(workspace)) fail(`partition outside coverage bar: ${workspace}`)
      let selection: LocalCoverageSelection
      if (resolveTreeIdentity({ root, env: gateEnv() }).mode !== 'product')
        selection = { kind: 'full', reason: 'Kit mode' }
      else {
        const encoded = options[2]
        if (
          !(
            encoded &&
            /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
          )
        )
          selection = { kind: 'full', reason: 'invalid push updates' }
        else {
          const bytes = Buffer.from(encoded, 'base64')
          if (bytes.length > 4096 || bytes.toString('base64') !== encoded)
            selection = { kind: 'full', reason: 'invalid push updates' }
          else {
            try {
              const updates = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
              selection = localCoverageSelection(root, options[1], updates, productApps)
            } catch {
              selection = { kind: 'full', reason: 'invalid push updates' }
            }
          }
        }
      }
      if (selection.kind === 'full')
        console.log(
          `root-gate: local pre-push coverage: full bar (${commandInert(selection.reason)})`,
        )
      else {
        localProductCoverage = selection.workspaces
        const detail = selection.fallbackReason
          ? `; all Product Apps: ${commandInert(selection.fallbackReason)}`
          : ''
        console.log(
          `root-gate: local pre-push coverage: Product workspaces only (${selection.workspaces.length}/${bar.length}: ${selection.workspaces.join(', ')}${detail})`,
        )
      }
    }
    const outcome =
      current.name === 'validate:tooling'
        ? await together(current.tasks, localTogether)
        : await runFull(root, current.tasks, run)
    if (outcome.code === 0) console.log('root-gate: full Root passed')
    process.exitCode = outcome.code
  } else if (
    current.name === 'validate:tooling' &&
    options.length === 4 &&
    options[0] === '--ci-tooling-shard' &&
    options[2] === '--receipt' &&
    options[3]
  ) {
    const selected = toolingSelection()
    console.log(
      `root-gate: tooling scope ${selected.scope} (${selected.tasks.length} tasks, ${selected.count} shards: ${commandInert(selected.reason)})`,
    )
    process.exitCode = await runToolingShard(
      options[1],
      options[3],
      selected.tasks,
      identity(current.recipeHash, current.runnerHash),
      selected.count,
      together,
    )
  } else if (
    current.name === 'validate:tooling' &&
    options.length === 4 &&
    options[0] === '--ci-tooling-join' &&
    options[1] &&
    options[2] === '--producers-result' &&
    options[3]
  ) {
    const selected = toolingSelection()
    joinTooling(
      options[1],
      options[3],
      selected.tasks,
      identity(current.recipeHash, current.runnerHash),
      selected.count,
    )
    console.log(`root-gate: tooling passed by current-run join (${selected.scope})`)
  } else if (
    options.length === 4 &&
    options[0] === '--ci-group' &&
    (options[1] === 'core' || options[1] === 'coverage') &&
    options[2] === '--receipt' &&
    options[3]
  ) {
    const group = options[1] as Group
    if (basename(options[3]) !== `root-${group}.json`) fail('incorrect receipt filename')
    const bound = identity(current.recipeHash, current.runnerHash)
    const tasks = selection(current.tasks, group)
    console.log(`root-gate: partial ${group} execution`)
    const outcome = group === 'core' ? await runFull(root, tasks, run) : run(tasks)
    writeFileSync(
      options[3],
      `${JSON.stringify({
        version: 1,
        group,
        ...bound,
        tasks,
        results: outcome.results,
        complete: outcome.code === 0,
      })}\n`,
      { flag: 'wx' },
    )
    process.exitCode = outcome.code
  } else if (
    options.length === 4 &&
    options[0] === '--ci-coverage-shard' &&
    options[1] &&
    options[2] === '--receipt' &&
    options[3]
  ) {
    const workspace = options[1]
    if (basename(options[3]) !== coverageReceiptName(workspace)) fail('incorrect receipt filename')
    const bound = identity(current.recipeHash, current.runnerHash)
    if (coveragePartitions().has(workspace))
      fail('partitioned workspace cannot run as a coverage shard')
    console.log(`root-gate: coverage shard ${workspace}`)
    const outcome = run(['test:coverage'], workspace)
    writeFileSync(
      options[3],
      `${JSON.stringify({
        version: 1,
        group: 'coverage',
        shard: workspace,
        ...bound,
        tasks: ['test:coverage'],
        results: outcome.results,
        complete: outcome.code === 0,
      })}\n`,
      { flag: 'wx' },
    )
    process.exitCode = outcome.code
  } else if (
    (options.length === 5 || (options.length === 6 && options[5] === '--proof')) &&
    options[0] === '--ci-coverage-part' &&
    options[3] === '--raw'
  ) {
    const workspace = options[1]
    const match = /^([1-8])\/([2-8])$/.exec(options[2])
    const { count, runnerHash } = partitionRun(workspace, current.runnerHash, options.length === 6)
    if (!match || count === undefined || count !== Number(match[2]) || Number(match[1]) > count)
      fail('invalid coverage part')
    bindCoverage(['test:coverage'], workspace)
    delete process.env.COVERAGE_ONLY
    runPart(
      root,
      workspace,
      Number(match[1]),
      count,
      options[4],
      identity(current.recipeHash, runnerHash),
    )
  } else if (
    (options.length === 6 || (options.length === 7 && options[6] === '--proof')) &&
    options[0] === '--ci-coverage-merge' &&
    options[2] === '--raw' &&
    options[4] === '--receipt'
  ) {
    const workspace = options[1]
    const { count, runnerHash } = partitionRun(workspace, current.runnerHash, options.length === 7)
    if (!count || basename(options[5]) !== coverageReceiptName(workspace))
      fail('invalid coverage merge')
    bindCoverage(['test:coverage'])
    mergeParts(
      root,
      workspace,
      count,
      options[3],
      options[5],
      identity(current.recipeHash, runnerHash),
    )
  } else if (
    current.name === 'validate:full' &&
    options.length === 6 &&
    options[0] === '--outer-proof-join' &&
    options[1] &&
    options[2] === '--producers-result' &&
    options[4] === '--parts-result'
  ) {
    joinOuterProof(
      options[1],
      options[3],
      options[5],
      current.tasks,
      identity(current.recipeHash, current.runnerHash),
      productApps,
      kitApps,
    )
    console.log('root-gate: all-omitted Product outer proof passed by current-run join')
  } else if (
    options.length === 8 &&
    options[0] === '--ci-join' &&
    options[1] &&
    options[2] === '--producers-result' &&
    options[4] === '--coverage-result' &&
    options[6] === '--parts-result'
  ) {
    const lightPush = joinReceipts(
      options[1],
      options[3],
      options[5],
      options[7],
      current.tasks,
      identity(current.recipeHash, current.runnerHash),
      productApps,
    )
    if (!lightPush) console.log('root-gate: full Root passed by current-run join')
  } else fail('invalid or ambiguous options')
} catch (error) {
  console.error(
    `root-gate: ${commandInert(error instanceof Error ? error.message : String(error))}`,
  )
  process.exitCode = 1
}
