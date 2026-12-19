import { lstatSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  type ReceiptIdentity,
  readReceipt,
  requireInventory,
  rerunGuidance,
  validateIdentity,
  validateResults,
} from './lib/root-gate-receipt'
import { toolingShardCount } from './lib/tooling-shards.ts'
import type { Outcome } from './root-gate-tasks'

// Tasks of one shard that run together. Measured on two- and four-CPU runners: two shortens
// every shard, four does not shorten the longest one (go-silex/unkillable-kit#233).
export const together = 2
// Tasks of a local run of the lane that go together, in recipe order. Measured beside
// `validate:full`, as pre-push runs it from eight logical CPUs, on a workstation of 24 and
// pinned to 8 and to 4 of them: with four the lane ends before `validate:full` in all three
// cases, and six, measured on 24 and on 8, does not shorten the push
// (go-silex/unkillable-kit#248).
export const localTogether = 4
// Median passing duration of each tooling task over ten hosted Kit runs of `ci` on `main`
// (runs 2071, 2075, 2078, 2096, 2101, 2106, 2107, 2113, 2119 and 2123 on 2026-12-17–18,
// following go-silex/unkillable-kit#586): the median of samples rounded to a tenth of a second,
// then rounded to whole seconds, at least 1. For the three suites sped up in
// go-silex/unkillable-kit#590 (`test:root-gate`, `test:product-root-gate`, and
// `test:release-prepare`), the hosted medians are scaled by measured back-to-back 2-vCPU
// before/after ratios until representative hosted samples are available. A shard runs `together`
// tasks at a time and a duration includes the time a task shared with another, so a shard takes at
// least the sum of its durations over `together`: with two at a time, each shard takes about half
// that sum. The duration of a task depends on what runs beside it, so a duration read in one plan
// is an estimate in another. CI logs carry one `root-gate:task` record per task; do not mix Kit
// and Product samples.
export const toolingSeconds: ReadonlyMap<string, number> = new Map([
  ['test:root-gate', 75],
  ['test:release-prepare', 29],
  ['test:create-product-preflight', 31],
  ['test:root-gate-better-auth:issuers', 50],
  ['test:root-gate-better-auth:inputs', 30],
  ['test:root-gate-better-auth:resolution', 25],
  ['test:kit-schema-sync', 4],
  ['test:root-gate-better-auth:cookies', 15],
  ['test:dogfood-zero-edit', 39],
  ['test:tsconfig-orphans', 52],
  ['test:root-gate-better-auth:enrollment', 34],
  ['test:kit-upgrade', 40],
  ['test:bar-ssot', 25],
  ['test:promote-deploy', 13],
  ['test:product-root-gate', 62],
  ['test:ci-join-no-node', 37],
  ['test:doc-hygiene', 22],
  ['test:lock-ranges', 7],
  ['test:typecheck-gate', 5],
  ['test:stack-contract', 5],
  ['test:trufflehog-pin', 8],
  ['test:migrations-contract', 7],
  ['test:migration-prefixes', 1],
  ['test:falsify', 2],
  ['test:knip-config', 3],
  ['test:tooling-selector', 16],
  ['test:design-document', 1],
  ['test:extract-dry-run', 16],
  ['test:deploy-verify', 3],
  ['test:production-alerts', 1],
  ['test:e2e-ci-runner', 7],
  ['test:import-boundary', 4],
  ['test:file-length', 4],
  ['test:pin-staging', 3],
  ['test:coverage-order', 3],
  ['test:ts-major', 1],
  ['test:dependabot-alert-slack', 1],
  ['test:merge-gate', 4],
  ['test:deny-upstream', 1],
  ['test:lefthook-deletes', 3],
  ['test:worktree-hooks', 1],
  ['test:vitest-cache', 5],
  ['test:hermetic-git', 1],
  ['test:self-test-runner', 1],
  ['test:folder-size', 1],
  ['test:ci-preflight', 2],
  ['test:root-gate-ci-context', 4],
  ['test:wrangler-migrations', 1],
  ['test:cf-builds', 2],
  ['test:debt', 1],
  ['test:bun-version', 1],
  ['test:release-age-excludes', 1],
  ['test:lock-provenance', 1],
  ['test:actions-pin', 1],
  ['test:deps-guard', 1],
  ['test:biome-strict', 1],
  ['test:skin-adapter', 1],
  ['test:gallery', 4],
])
const unmeasuredSeconds = 10
// Tasks that keep the runner busy on their own: each Better Auth group runs one workspace per
// CPU, up to four (go-silex/unkillable-kit#200), and `test:root-gate`, `test:product-root-gate`,
// and `test:release-prepare` fan out independent fixture slices across available CPUs
// (go-silex/unkillable-kit#590). Marking them wide spreads them across shards and avoids starting
// two wide tasks together at shard start (the order is not a lock once a slot frees; see below and
// go-silex/unkillable-kit#235).
export const wideTasks: ReadonlySet<string> = new Set([
  'test:root-gate-better-auth:issuers',
  'test:root-gate-better-auth:inputs',
  'test:root-gate-better-auth:resolution',
  'test:root-gate-better-auth:cookies',
  'test:root-gate-better-auth:enrollment',
  'test:root-gate',
  'test:product-root-gate',
  'test:release-prepare',
])
const fail = (message: string): never => {
  throw new Error(message)
}

export function toolingPlan(tasks: string[], count: number) {
  return toolingShardTasks(tasks, toolingSeconds, wideTasks, count).map((selected, offset) => {
    if (selected.length === 0) fail('empty tooling shard')
    const index = offset + 1
    return { index, count, id: `tooling-${index}` }
  })
}

/**
 * Deals the tasks onto the least-loaded shard (lowest index on ties): the wide ones first, then
 * the others, longest first each time. The aim is shards of close estimated load whatever the
 * recipe order, with the wide tasks spread over them.
 *
 * A shard runs `together` tasks at a time, started in the order listed: its longest other tasks,
 * one fewer than that, then its wide tasks, then the rest, longest first. The wide tasks follow
 * each other while those longest tasks last. Longest first leaves the short tasks for the end:
 * the aim is a short stretch where one task runs alone, which the order does not guarantee. The
 * order is no lock either: once those longest tasks have ended, the next task starts beside a
 * wide task that still runs.
 */
export function toolingShardTasks(
  tasks: string[],
  seconds = toolingSeconds,
  wide = wideTasks,
  count = toolingShardCount('product'),
): string[][] {
  const shards = Array.from({ length: count }, () => ({
    load: 0,
    wide: [] as string[],
    others: [] as string[],
  }))
  const weighed = tasks.map((task, position) => ({
    task,
    position,
    wide: wide.has(task),
    weight: seconds.get(task) ?? unmeasuredSeconds,
  }))
  weighed.sort(
    (a, b) => Number(b.wide) - Number(a.wide) || b.weight - a.weight || a.position - b.position,
  )
  for (const item of weighed) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best))
    lightest.load += item.weight
    lightest[item.wide ? 'wide' : 'others'].push(item.task)
  }
  return shards.map((shard) => [
    ...shard.others.slice(0, together - 1),
    ...shard.wide,
    ...shard.others.slice(together - 1),
  ])
}

function toolingTasks(tasks: string[], index: number, count: number) {
  return toolingShardTasks(tasks, toolingSeconds, wideTasks, count)[index - 1]
}

export async function runToolingShard(
  spec: string,
  path: string,
  tasks: string[],
  identity: ReceiptIdentity,
  count: number,
  run: (tasks: string[], limit: number) => Promise<Outcome>,
) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec)
  if (!match || Number(match[2]) !== count || Number(match[1]) > count)
    return fail('invalid tooling shard')
  const index = Number(match[1])
  toolingPlan(tasks, count)
  if (basename(path) !== `tooling-${index}.json`) fail('incorrect tooling receipt filename')
  const selected = toolingTasks(tasks, index, count)
  const outcome = await run(selected, together)
  writeFileSync(
    path,
    `${JSON.stringify({ version: 1, group: 'tooling', index, count, ...identity, tasks: selected, results: outcome.results, complete: outcome.code === 0 })}\n`,
    { flag: 'wx' },
  )
  return outcome.code
}

export function joinTooling(
  dir: string,
  status: string,
  tasks: string[],
  identity: ReceiptIdentity,
  count: number,
) {
  if (status !== 'success')
    fail(rerunGuidance('producer matrix did not succeed', identity.runAttempt))
  const plan = toolingPlan(tasks, count)
  const expected = plan.map(
    ({ index }) => `tooling-${identity.runId}-${identity.runAttempt}-${index}`,
  )
  requireInventory(dir, expected, 'tooling receipt inventory mismatch', identity.runAttempt)
  for (const { index } of plan) {
    const folder = join(dir, `tooling-${identity.runId}-${identity.runAttempt}-${index}`)
    validateToolingArtifact(folder, index, tasks, identity, count)
  }
}

function validateToolingArtifact(
  folder: string,
  index: number,
  tasks: string[],
  identity: ReceiptIdentity,
  count: number,
) {
  if (!lstatSync(folder).isDirectory()) fail('tooling artifact must be a directory')
  const filename = `tooling-${index}.json`
  if (JSON.stringify(readdirSync(folder)) !== JSON.stringify([filename]))
    fail('tooling artifact inventory mismatch')
  const receipt = readReceipt(join(folder, filename), 'tooling receipt')
  validateIdentity(
    receipt,
    { ...identity, version: 1, group: 'tooling', index, count, complete: true },
    'tooling receipt',
  )
  validateResults(receipt, toolingTasks(tasks, index, count), 'tooling receipt')
}
