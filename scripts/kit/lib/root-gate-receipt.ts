import { lstatSync, readFileSync } from 'node:fs'

export type ReceiptIdentity = {
  repository: string
  checkoutSha: string
  runId: string
  runAttempt: string
  recipeHash: string
  runnerHash: string
}

export function readReceipt(path: string, label: string): Record<string, unknown> {
  if (!lstatSync(path).isFile()) throw new Error(`${label} must be a regular file`)
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`malformed ${label}`)
  return value as Record<string, unknown>
}

export function validateIdentity(
  receipt: Record<string, unknown>,
  expected: object,
  label: string,
) {
  for (const [key, value] of Object.entries(expected))
    if (receipt[key] !== value) throw new Error(`${label} mismatch: ${key}`)
}

export function validateResults(
  receipt: Record<string, unknown>,
  selected: string[],
  label: string,
) {
  if (
    !Array.isArray(receipt.tasks) ||
    JSON.stringify(receipt.tasks) !== JSON.stringify(selected) ||
    !Array.isArray(receipt.results) ||
    receipt.results.length !== selected.length
  )
    throw new Error(`${label} task inventory mismatch`)
  for (let i = 0; i < selected.length; i++) {
    const result = receipt.results[i]
    if (
      !result ||
      typeof result !== 'object' ||
      Array.isArray(result) ||
      result.task !== selected[i] ||
      result.exitCode !== 0
    )
      throw new Error(`${label} result mismatch`)
  }
}
