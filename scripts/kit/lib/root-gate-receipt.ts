import { lstatSync, readFileSync } from 'node:fs'

export type ReceiptIdentity = {
  repository: string
  checkoutSha: string
  runId: string
  runAttempt: string
  recipeHash: string
  runnerHash: string
}

const fail = (message: string): never => {
  throw new Error(message)
}

type Kind = 'core' | 'coverage' | 'tooling'

function regularFile(path: string, kind: Kind) {
  if (!lstatSync(path).isFile())
    fail(
      kind === 'tooling'
        ? 'tooling receipt must be a regular file'
        : 'receipt must be a regular file',
    )
}

function readReceipt(path: string, kind: Kind): unknown {
  // Coverage historically checks the shard and partition before checking file type.
  if (kind !== 'coverage') regularFile(path, kind)
  return JSON.parse(readFileSync(path, 'utf8'))
}

function validateCommon(
  value: unknown,
  kind: Kind,
  selected: string[],
  identity: ReceiptIdentity,
  extra: Record<string, unknown> = {},
) {
  const prefix = kind === 'tooling' ? 'tooling ' : ''
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(`malformed ${prefix}receipt`)
  const receipt = value as Record<string, unknown>
  validateIdentity(receipt, kind, identity, extra)
  validateResults(receipt, selected, prefix)
}

function validateIdentity(
  receipt: Record<string, unknown>,
  kind: Kind,
  identity: ReceiptIdentity,
  extra: Record<string, unknown>,
) {
  if (kind === 'tooling') {
    const entries = Object.entries(receipt)
    for (const [key, item] of Object.entries({
      ...identity,
      version: 1,
      group: kind,
      ...extra,
      complete: true,
    })) {
      if (!entries.some(([actualKey, actual]) => actualKey === key && actual === item))
        fail(`tooling receipt mismatch: ${key}`)
    }
  } else {
    if (receipt.version !== 1 || receipt.group !== kind || receipt.complete !== true)
      fail('invalid receipt status or group')
    for (const [key, item] of Object.entries(identity))
      if (receipt[key] !== item) fail(`receipt identity mismatch: ${key}`)
  }
}

function validateResults(receipt: Record<string, unknown>, selected: string[], prefix: string) {
  if (
    !Array.isArray(receipt.tasks) ||
    JSON.stringify(receipt.tasks) !== JSON.stringify(selected) ||
    !Array.isArray(receipt.results) ||
    receipt.results.length !== selected.length
  )
    fail(`${prefix}receipt task inventory mismatch`)
  for (let i = 0; i < selected.length; i++) {
    const result = (receipt.results as unknown[])[i]
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      (result as Record<string, unknown>).task !== selected[i] ||
      (result as Record<string, unknown>).exitCode !== 0
    )
      fail(`${prefix}receipt result mismatch`)
  }
}

export function validateCoreReceipt(path: string, selected: string[], identity: ReceiptIdentity) {
  validateCommon(readReceipt(path, 'core'), 'core', selected, identity)
}

export function validateCoverageReceipt(
  path: string,
  file: string,
  receiptName: (workspace: string) => string,
  missing: Set<string>,
  partitions: Map<string, number>,
  selected: string[],
  identity: ReceiptIdentity,
) {
  const value = readReceipt(path, 'coverage')
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('shard' in value) ||
    typeof value.shard !== 'string' ||
    receiptName(value.shard) !== file
  )
    return fail('malformed coverage shard')
  const workspace = value.shard
  if (!missing.delete(workspace))
    fail(`coverage receipt does not match the selected workspace bar: ${workspace}`)
  const receipt = value as Record<string, unknown> & {
    partition?: { count?: unknown; blobs?: unknown }
  }
  const count = partitions.get(workspace)
  if (
    count === undefined
      ? 'partition' in receipt
      : receipt.partition?.count !== count ||
        !Array.isArray(receipt.partition?.blobs) ||
        receipt.partition.blobs.length !== count ||
        !receipt.partition.blobs.every(
          (item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item),
        )
  )
    fail('coverage receipt partition mode mismatch')
  regularFile(path, 'coverage')
  validateCommon(value, 'coverage', selected, identity)
}

export function validateToolingReceipt(
  path: string,
  selected: string[],
  identity: ReceiptIdentity,
  index: number,
  count: number,
) {
  validateCommon(readReceipt(path, 'tooling'), 'tooling', selected, identity, { index, count })
}
