import { join } from 'node:path'
import {
  type ReceiptIdentity,
  readReceipt,
  rerunGuidance,
  validateIdentity,
  validateResults,
} from './lib/root-gate-receipt'

export type Group = 'core' | 'coverage'

function fail(message: string): never {
  throw new Error(message)
}

export function selection(tasks: string[], group: Group) {
  return tasks.filter((task) => (task === 'test:coverage') === (group === 'coverage'))
}

export function validateReceipt(
  receipt: Record<string, unknown>,
  group: Group,
  tasks: string[],
  expected: ReceiptIdentity,
) {
  if (receipt.version !== 1 || receipt.group !== group || receipt.complete !== true)
    fail('invalid receipt status or group')
  validateIdentity(receipt, expected, 'receipt identity')
  validateResults(receipt, selection(tasks, group), 'receipt')
}

export function coverageReceiptName(workspace: string): string {
  if (!/^(apps|packages)\/[A-Za-z0-9._-]+$/.test(workspace) || /\/\.{1,2}$/.test(workspace))
    fail('invalid coverage shard')
  return `root-coverage-${workspace.replace('/', '__')}.json`
}

export type CoverageSelection = {
  workspaces: string[]
  partitions: Map<string, number>
  pr: boolean
}

export function validateCoverageProducers(
  { workspaces, partitions, pr }: CoverageSelection,
  coverageResult: string,
  partsResult: string,
  runAttempt: string,
) {
  for (const [label, result, partitioned] of [
    ['coverage', coverageResult, false],
    ['coverage partitions', partsResult, true],
  ] as const) {
    if (result === 'success') continue
    const empty = !workspaces.some((workspace) => partitions.has(workspace) === partitioned)
    if (!(result === 'skipped' && empty && (partitioned || pr)))
      fail(rerunGuidance(`${label} producer did not succeed: ${result}`, runAttempt))
  }
}

export function joinShards(
  dir: string,
  entries: string[],
  shards: string[],
  tasks: string[],
  expected: ReceiptIdentity,
  { workspaces, partitions }: CoverageSelection,
) {
  const refusal = 'expected Core plus one receipt per selected coverage workspace'
  if (!entries.includes('root-core.json')) fail(rerunGuidance(refusal, expected.runAttempt))
  if (entries.length !== shards.length + 1) fail(refusal)
  validateReceipt(readReceipt(join(dir, 'root-core.json'), 'core receipt'), 'core', tasks, expected)
  const missing = new Set(workspaces)
  for (const file of shards) {
    const receipt = readReceipt(join(dir, file), 'coverage shard')
    const workspace = receipt.shard
    if (typeof workspace !== 'string' || coverageReceiptName(workspace) !== file)
      fail('malformed coverage shard')
    if (!missing.delete(workspace))
      fail(`coverage receipt does not match the selected workspace bar: ${workspace}`)
    const partition = receipt.partition as { count?: unknown; blobs?: unknown } | undefined
    const count = partitions.get(workspace)
    if (
      count === undefined
        ? 'partition' in receipt
        : partition?.count !== count ||
          !Array.isArray(partition?.blobs) ||
          partition.blobs.length !== count ||
          !partition.blobs.every(
            (item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item),
          )
    )
      fail('coverage receipt partition mode mismatch')
    validateReceipt(receipt, 'coverage', tasks, expected)
  }
  if (missing.size) {
    const refusal = `coverage receipts missing from the selected workspace bar: ${[...missing].join(', ')}`
    fail(rerunGuidance(refusal, expected.runAttempt))
  }
}
