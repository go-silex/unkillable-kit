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
import type { Outcome } from './root-gate-tasks'

// Tasks of one shard that run together. Measured on two- and four-CPU runners: two shortens
// every shard, four does not shorten the longest one (go-silex/unkillable-kit#233).
export const together = 2

const fail = (message: string): never => {
  throw new Error(message)
}

/**
 * Descriptors for batches the caller already chose. Kit weight-packing and Product
 * batching both stop before this module, so a Product plan does not depend on Kit weights.
 * An empty batch is refused: a hosted matrix entry with nothing to run is not a shard.
 */
export function probePlan(batches: string[][]) {
  const count = batches.length
  return batches.map((selected, offset) => {
    if (selected.length === 0) fail('empty tooling shard')
    const index = offset + 1
    return { index, count, id: `tooling-${index}` }
  })
}

export async function runProbeBatch(
  spec: string,
  path: string,
  batches: string[][],
  identity: ReceiptIdentity,
  run: (tasks: string[], limit: number) => Promise<Outcome>,
) {
  const count = batches.length
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec)
  if (!match || Number(match[2]) !== count || Number(match[1]) > count)
    return fail('invalid tooling shard')
  const index = Number(match[1])
  probePlan(batches)
  if (basename(path) !== `tooling-${index}.json`) fail('incorrect tooling receipt filename')
  const selected = batches[index - 1]
  const outcome = await run(selected, together)
  writeFileSync(
    path,
    `${JSON.stringify({ version: 1, group: 'tooling', index, count, ...identity, tasks: selected, results: outcome.results, complete: outcome.code === 0 })}\n`,
    { flag: 'wx' },
  )
  return outcome.code
}

export function joinProbeBatches(
  dir: string,
  status: string,
  batches: string[][],
  identity: ReceiptIdentity,
) {
  if (status !== 'success')
    fail(rerunGuidance('producer matrix did not succeed', identity.runAttempt))
  const plan = probePlan(batches)
  const expected = plan.map(
    ({ index }) => `tooling-${identity.runId}-${identity.runAttempt}-${index}`,
  )
  requireInventory(dir, expected, 'tooling receipt inventory mismatch', identity.runAttempt)
  for (const { index } of plan) {
    const folder = join(dir, `tooling-${identity.runId}-${identity.runAttempt}-${index}`)
    validateProbeArtifact(folder, index, batches[index - 1], identity, batches.length)
  }
}

function validateProbeArtifact(
  folder: string,
  index: number,
  selected: string[],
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
  validateResults(receipt, selected, 'tooling receipt')
}
