import { PARTITION_COUNTS } from './lib/kit-apps.ts'

// The first step records epoch seconds. Ignore impossible or stale samples, and do
// not warn at exactly 75 %. This is job time, not the workflow's end-to-end budget.
function timeoutMargin(started: string | undefined, timeout: string | undefined, now: number) {
  if (!(/^[1-9]\d{0,11}$/.test(started ?? '') && /^[1-9]\d{0,3}$/.test(timeout ?? ''))) return
  const elapsed = Math.floor(now / 1000) - Number(started)
  const threshold = Number(timeout) * 45
  if (elapsed <= threshold || elapsed > Number(timeout) * 60) return
  return { elapsed, threshold }
}

function warning(title: string, message: string) {
  // Workflow-command data escaping keeps `%` and line breaks literal in the annotation.
  return `::warning title=${title}::${message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
}

export function jobMarginWarning(env: Record<string, string | undefined>, now: number) {
  const timeout = env.ROOT_JOB_TIMEOUT_MINUTES
  const margin = timeoutMargin(env.ROOT_JOB_STARTED_AT, timeout, now)
  if (!(margin && env.GITHUB_JOB)) return
  return warning(
    'Root job timeout margin',
    `${env.GITHUB_JOB} ran ${margin.elapsed} s since its first step, over the ${margin.threshold} s threshold (75 % of its ${timeout}-minute timeout).`,
  )
}

if (import.meta.main) {
  const message = jobMarginWarning(process.env, Date.now())
  if (message) console.log(message)
}

/**
 * The warning of a part that ends less than 25 % under its job timeout (go-silex/unkillable-kit#684).
 * The advice is capped by the counts a declaration accepts and the discovered test files
 * (go-silex/unkillable-kit#831): below the cap, a higher count; at it, the remaining levers. A
 * declaration discovery refused gets no repair advice; the warning refers to the discovery error.
 */
export function partMarginWarning(
  env: Record<string, string | undefined>,
  now: number,
  workspace: string,
  index: number,
  count: number,
  files?: number,
): string | undefined {
  const timeout = env.COVERAGE_PART_TIMEOUT_MINUTES
  const margin = timeoutMargin(env.COVERAGE_PART_STARTED_AT, timeout, now)
  if (!margin) return undefined
  const { elapsed, threshold } = margin
  const { min, max } = PARTITION_COUNTS
  const ceiling = Math.min(max, files ?? max)
  let advice = `Raise the declared count in config/product/coverage-partitions.txt (up to ${ceiling}) or recalibrate config/product/coverage-file-weights.json.`
  if (ceiling < min || count > ceiling)
    advice = `Coverage refused this declaration for its discovered test files (${files}): see the discovery error.`
  else if (count === ceiling)
    advice = `The declared count already reaches ${ceiling < max ? `one part per discovered test file (${ceiling})` : `the maximum of ${max}`}: recalibrate config/product/coverage-file-weights.json, or shorten or split the slowest test files and their setup without removing tests or weakening isolation.`
  const message = `${workspace} coverage part ${index}/${count} ran ${elapsed} s since the part job's first step, over the ${threshold} s threshold (75 % of its ${timeout}-minute timeout). ${advice}`
  return warning('Coverage part timeout margin', message)
}
