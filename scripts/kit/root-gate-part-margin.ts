import { PARTITION_COUNTS } from './lib/kit-apps.ts'

/**
 * The warning of a part that ends less than 25 % under its job timeout (go-silex/unkillable-kit#684).
 * The part job passes its first step's epoch second and the timeout it runs under; a missing or
 * malformed value, or a start after now or more than the timeout ago, cannot be this live job's,
 * so there is nothing to compare. Whole seconds; at exactly 75 % there is no warning.
 * The advice stays within the counts a declaration accepts, capped by the discovered test files
 * (go-silex/unkillable-kit#831): below the cap, a higher count; above it, a lower one or, when no
 * count fits, removing the declaration; at it, the remaining levers.
 */
export function partMarginWarning(
  env: Record<string, string | undefined>,
  now: number,
  workspace: string,
  index: number,
  count: number,
  files?: number,
): string | undefined {
  const started = env.COVERAGE_PART_STARTED_AT ?? ''
  const timeout = env.COVERAGE_PART_TIMEOUT_MINUTES ?? ''
  if (!(/^[1-9]\d{0,11}$/.test(started) && /^[1-9]\d{0,3}$/.test(timeout))) return undefined
  const elapsed = Math.floor(now / 1000) - Number(started)
  const threshold = Number(timeout) * 45 // 75 % of the timeout, in seconds
  if (elapsed <= threshold || elapsed > Number(timeout) * 60) return undefined
  const { min, max } = PARTITION_COUNTS
  const ceiling = Math.min(max, files ?? max)
  let advice = `Raise the declared count in config/product/coverage-partitions.txt (up to ${ceiling}) or recalibrate config/product/coverage-file-weights.json.`
  if (ceiling < min)
    advice = `Vitest discovered fewer test files (${files}) than the minimum of ${min} parts: remove this App's line from config/product/coverage-partitions.txt to return it to unpartitioned coverage.`
  else if (count > ceiling)
    advice = `Lower the declared count in config/product/coverage-partitions.txt to at most ${ceiling}, one part per discovered test file.`
  else if (count === ceiling)
    advice = `The declared count already reaches ${ceiling < max ? `one part per discovered test file (${ceiling})` : `the maximum of ${max}`}: recalibrate config/product/coverage-file-weights.json, or shorten or split the slowest test files and their setup without removing tests or weakening isolation.`
  const message = `${workspace} coverage part ${index}/${count} ran ${elapsed} s since the part job's first step, over the ${threshold} s threshold (75 % of its ${timeout}-minute timeout). ${advice}`
  // Workflow-command data escaping keeps `%` and line breaks literal in the annotation.
  return `::warning title=Coverage part timeout margin::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
}
