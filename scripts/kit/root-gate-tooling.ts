import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Outcome } from './root-gate-tasks'

const count = 3
// Tasks of one shard that run together. Measured on two- and four-CPU runners: two shortens
// every shard, four does not shorten the longest one (go-silex/unkillable-kit#233).
const together = 2
// Tasks of a local run of the lane that go together, in recipe order. Measured beside
// `validate:full`, as pre-push runs it from eight logical CPUs, on a workstation of 24 and
// pinned to 8 and to 4 of them: with four the lane ends before `validate:full` in all three
// cases, and six, measured on 24 and on 8, does not shorten the push
// (go-silex/unkillable-kit#248).
export const localTogether = 4
// Median passing duration of each tooling task over six hosted Kit runs with two tasks at a
// time, in the shard plan before this one (go-silex/unkillable-kit#235): the median of samples
// rounded to a tenth of a second, then rounded to whole seconds, at least 1. The four files of
// the former `test:root-gate` are timed from the timestamps of its log. The duration of a task
// depends on what runs beside it, so a duration read in one plan is an estimate in another.
// Product runners are not measured.
// Re-measure when a task changes cost: CI logs carry one `root-gate:task` record per task.
// Bun ports from go-silex/unkillable-kit#306 use the median of three local passing runs.
export const toolingSeconds: ReadonlyMap<string, number> = new Map([
  ['test:root-gate', 32], // Local median after integrating go-silex/unkillable-kit#319: 32.217 s.
  ['test:release-prepare', 54],
  ['test:create-product-preflight', 20],
  ['test:root-gate-better-auth:issuers', 36],
  ['test:root-gate-better-auth:resolution', 35],
  ['test:kit-schema-sync', 3],
  ['test:root-gate-better-auth:cookies', 27],
  ['test:dogfood-zero-edit', 8],
  ['test:tsconfig-orphans', 35],
  ['test:root-gate-better-auth:enrollment', 19],
  ['test:kit-upgrade', 7],
  ['test:bar-ssot', 14],
  ['test:promote-deploy', 6],
  ['test:product-root-gate', 15],
  ['test:ci-join-no-node', 11], // Local median of three runs: 11.46 s, rounded as above.
  ['test:doc-hygiene', 6],
  ['test:lock-ranges', 14],
  ['test:typecheck-gate', 3],
  ['test:stack-contract', 2],
  ['test:trufflehog-pin', 5],
  ['test:migrations-contract', 7],
  ['test:migration-prefixes', 1],
  ['test:falsify', 2],
  ['test:knip-config', 5],
  ['test:tooling-selector', 5],
  ['test:extract-dry-run', 3],
  ['test:deploy-verify', 3],
  ['test:production-alerts', 1],
  ['test:e2e-ci-runner', 3], // Local median of five runs: 2.90 s, rounded as above.
  ['test:import-boundary', 1],
  ['test:file-length', 2],
  ['test:pin-staging', 2], // Local median of three runs, rounded as above; no hosted samples yet.
  ['test:coverage-order', 2], // Local median of three runs: 1.52 s, rounded as above.
  ['test:ts-major', 1],
  ['test:dependabot-alert-slack', 1],
  ['test:merge-gate', 1],
  ['test:deny-upstream', 1],
  ['test:lefthook-deletes', 1],
  ['test:worktree-hooks', 1], // Local median of three runs, rounded as above; no hosted samples yet.
  ['test:vitest-cache', 3], // Local median of three runs: 3.38 s, rounded as above.
  ['test:hermetic-git', 1],
  ['test:self-test-runner', 1],
  ['test:folder-size', 1],
  ['test:ci-preflight', 1],
  ['test:root-gate-ci-context', 1],
  ['test:wrangler-migrations', 1],
  ['test:cf-builds', 1],
  ['test:debt', 3],
  ['test:bun-version', 1],
  ['test:release-age-excludes', 1],
  ['test:lock-provenance', 1],
  ['test:actions-pin', 1],
  ['test:deps-guard', 1],
  ['test:biome-strict', 1],
])
const unmeasuredSeconds = 10
// Tasks that keep the runner busy on their own: a Better Auth group runs one workspace per CPU,
// up to four (go-silex/unkillable-kit#200). On the hosted Kit runner two groups side by side take
// about twice as long each (go-silex/unkillable-kit#235).
export const wideTasks: ReadonlySet<string> = new Set([
  'test:root-gate-better-auth:issuers',
  'test:root-gate-better-auth:resolution',
  'test:root-gate-better-auth:cookies',
  'test:root-gate-better-auth:enrollment',
])
const fail = (message: string): never => {
  throw new Error(message)
}
type Identity = {
  repository: string
  checkoutSha: string
  runId: string
  runAttempt: string
  recipeHash: string
  runnerHash: string
}

export function toolingPlan(tasks: string[]) {
  return toolingShardTasks(tasks).map((selected, offset) => {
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

function toolingTasks(tasks: string[], index: number) {
  return toolingShardTasks(tasks)[index - 1]
}

export async function runToolingShard(
  spec: string,
  path: string,
  tasks: string[],
  identity: Identity,
  run: (tasks: string[], limit: number) => Promise<Outcome>,
) {
  const match = /^([1-3])\/3$/.exec(spec)
  if (!match) return fail('invalid tooling shard')
  const index = Number(match[1])
  toolingPlan(tasks)
  if (basename(path) !== `tooling-${index}.json`) fail('incorrect tooling receipt filename')
  const selected = toolingTasks(tasks, index)
  const outcome = await run(selected, together)
  writeFileSync(
    path,
    `${JSON.stringify({ version: 1, group: 'tooling', index, count, ...identity, tasks: selected, results: outcome.results, complete: outcome.code === 0 })}\n`,
    { flag: 'wx' },
  )
  return outcome.code
}

export function joinTooling(dir: string, status: string, tasks: string[], identity: Identity) {
  if (status !== 'success') fail('producer matrix did not succeed')
  const plan = toolingPlan(tasks)
  const entries = readdirSync(dir).sort()
  const expected = plan
    .map(({ index }) => `tooling-${identity.runId}-${identity.runAttempt}-${index}`)
    .sort()
  if (JSON.stringify(entries) !== JSON.stringify(expected))
    fail('tooling receipt inventory mismatch')
  for (const { index } of plan) {
    const folder = join(dir, `tooling-${identity.runId}-${identity.runAttempt}-${index}`)
    validateToolingReceipt(folder, index, tasks, identity)
  }
}

function validateToolingReceipt(
  folder: string,
  index: number,
  tasks: string[],
  identity: Identity,
) {
  if (!lstatSync(folder).isDirectory()) fail('tooling artifact must be a directory')
  const filename = `tooling-${index}.json`
  if (JSON.stringify(readdirSync(folder)) !== JSON.stringify([filename]))
    fail('tooling artifact inventory mismatch')
  const path = join(folder, filename)
  if (!lstatSync(path).isFile()) fail('tooling receipt must be a regular file')
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('malformed tooling receipt')
  const entries = Object.entries(value)
  const expected = { ...identity, version: 1, group: 'tooling', index, count, complete: true }
  for (const [key, item] of Object.entries(expected)) {
    if (!entries.some(([actualKey, actual]) => actualKey === key && actual === item))
      fail(`tooling receipt mismatch: ${key}`)
  }
  validateToolingResults(value, toolingTasks(tasks, index))
}

function validateToolingResults(receipt: object, selected: string[]) {
  if (!('tasks' in receipt && 'results' in receipt))
    return fail('tooling receipt task inventory mismatch')
  const results = receipt.results
  if (
    JSON.stringify(receipt.tasks) !== JSON.stringify(selected) ||
    !Array.isArray(results) ||
    results.length !== selected.length
  )
    return fail('tooling receipt task inventory mismatch')
  for (let i = 0; i < selected.length; i++) {
    const result: unknown = results[i]
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      !('task' in result) ||
      !('exitCode' in result) ||
      result.task !== selected[i] ||
      result.exitCode !== 0
    )
      fail('tooling receipt result mismatch')
  }
}
