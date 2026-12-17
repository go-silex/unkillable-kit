// Pure comparison of one service's telemetry before and after a release change.
// Correlation only: a result never establishes that the release caused the change.

import {
  MAX_RELEASE_DEPLOYMENTS,
  MAX_RELEASE_SAMPLES,
  type RegressionThresholds,
  type ReleaseComparison,
  type ReleaseComparisonInput,
  type ReleaseDeployment,
  type ReleaseEvidence,
  type ReleaseInvalidReason,
  type ReleaseMeasurement,
  type ReleaseMeasurementResult,
  type ReleaseSample,
  type ReleaseScope,
  type ReleaseWindow,
  regressionThresholds,
} from './regression-types'

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

class Invalid extends Error {
  constructor(readonly reason: ReleaseInvalidReason) {
    super(reason)
  }
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Invalid('invalid-identifier')
  return value
}

function instant(value: unknown): number {
  const time = typeof value === 'string' && UTC_INSTANT.test(value) ? Date.parse(value) : Number.NaN
  // Date.parse rolls impossible dates such as February 30 over to another day.
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().slice(0, 19) !== (value as string).slice(0, 19)
  )
    throw new Invalid('invalid-window')
  return time
}

type Interval = { start: number; end: number }

function interval(window: ReleaseWindow): Interval {
  const start = instant(window.start)
  const end = instant(window.end)
  if (end <= start) throw new Invalid('invalid-window')
  return { start, end }
}

function count(value: unknown, max: number): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= max
}

type Bucket = Interval & {
  invocations: number
  http5xx: number | null
  failures: number | null
  wallMs: number | null
  coverage: number
  releases: readonly string[] | undefined
}

function bucket(sample: ReleaseSample, scope: ReleaseScope): Bucket {
  if (
    sample.orgId !== scope.orgId ||
    sample.service !== scope.service ||
    sample.environment !== scope.environment
  )
    throw new Invalid('scope-mismatch')
  const { start, end } = interval(sample)
  const { invocations, http5xx, failures, wallMs, coverage, releases } = sample
  const consistent =
    count(invocations, Number.MAX_SAFE_INTEGER) &&
    (http5xx === null || count(http5xx, invocations)) &&
    (failures === null || count(failures, invocations)) &&
    (wallMs === null || (invocations > 0 && Number.isFinite(wallMs) && wallMs >= 0)) &&
    Number.isFinite(coverage) &&
    coverage >= 0 &&
    coverage <= 1 &&
    (coverage > 0 || invocations === 0)
  if (!consistent) throw new Invalid('contradictory-sample')
  if (releases !== undefined) checkReleaseTags(releases, invocations)
  return { start, end, invocations, http5xx, failures, wallMs, coverage, releases }
}

/** Only a bucket without invocations can have no release. */
function checkReleaseTags(releases: readonly string[], invocations: number): void {
  if (!Array.isArray(releases) || (releases.length === 0 && invocations > 0))
    throw new Invalid('contradictory-sample')
  for (const release of releases) identifier(release)
}

/** Buckets wholly inside `window`, ordered; partial or duplicate coverage is invalid. */
function windowBuckets(buckets: readonly Bucket[], window: Interval, release: string): Bucket[] {
  const inside: Bucket[] = []
  for (const item of buckets) {
    if (item.end <= window.start || item.start >= window.end) continue
    if (item.start < window.start || item.end > window.end)
      throw new Invalid('sample-crosses-window')
    if (item.releases?.length && (item.releases.length !== 1 || item.releases[0] !== release))
      throw new Invalid('mixed-version')
    inside.push(item)
  }
  inside.sort((a, b) => a.start - b.start)
  for (let index = 1; index < inside.length; index++) {
    if (inside[index].start < inside[index - 1].end) throw new Invalid('overlapping-samples')
  }
  return inside
}

type Transition = { from: string; to: string; startedAt: number; completedAt: number }

/** Ordered transitions; each must start after the previous one completes, from its release. */
function transitions(deployments: readonly ReleaseDeployment[]): Transition[] {
  if (deployments.length > MAX_RELEASE_DEPLOYMENTS) throw new Invalid('too-many-deployments')
  const ordered = deployments
    .map((deployment) => ({
      from: identifier(deployment.from),
      to: identifier(deployment.to),
      startedAt: instant(deployment.startedAt),
      completedAt: instant(deployment.completedAt),
    }))
    .sort((a, b) => a.startedAt - b.startedAt)
  for (const [index, transition] of ordered.entries()) {
    const next = ordered[index + 1]
    if (
      transition.completedAt < transition.startedAt ||
      (next && (next.startedAt < transition.completedAt || next.from !== transition.to))
    )
      throw new Invalid('contradictory-deployments')
  }
  return ordered
}

/**
 * Requires a consistent transition record in which neither window touches a transition and
 * exactly one transition, from the baseline to the candidate release, separates them.
 */
function checkTransition(
  deployments: readonly ReleaseDeployment[],
  windows: readonly [Interval, Interval],
  releases: { baseline: string; candidate: string },
): void {
  const [baseline, candidate] = windows
  let between: Transition | undefined
  for (const transition of transitions(deployments)) {
    if (windows.some((w) => transition.startedAt < w.end && transition.completedAt > w.start))
      throw new Invalid('window-outside-release')
    if (transition.startedAt >= baseline.end && transition.completedAt <= candidate.start) {
      if (between) throw new Invalid('non-adjacent-releases')
      between = transition
    }
  }
  if (!between) throw new Invalid('unidentified-release')
  if (between.from !== releases.baseline || between.to !== releases.candidate)
    throw new Invalid('release-mismatch')
}

/**
 * A change equal to a threshold meets it. Dividing counts and subtracting values rounds by a few
 * units in the last place of the largest operand (`scale`); only that error is forgiven.
 */
function meets(change: number, threshold: number, scale: number): boolean {
  return change >= threshold - 4 * Number.EPSILON * Math.max(scale, threshold)
}

function evidence(
  buckets: readonly Bucket[],
  window: Interval,
  measurement: ReleaseMeasurement,
): ReleaseEvidence {
  const totals = { invocations: 0, observedMs: 0, numerator: 0 }
  for (const item of buckets) {
    const value =
      measurement === 'http5xxRate'
        ? item.http5xx
        : measurement === 'failureRate'
          ? item.failures
          : item.invocations === 0
            ? 0
            : item.wallMs
    if (value === null) continue
    totals.invocations += item.invocations
    totals.observedMs += (item.end - item.start) * item.coverage
    totals.numerator += measurement === 'meanWallMs' ? value * item.invocations : value
  }
  return {
    invocations: totals.invocations,
    coverage: totals.observedMs / (window.end - window.start),
    value: totals.invocations > 0 ? totals.numerator / totals.invocations : null,
  }
}

function compareMeasurement(
  measurement: ReleaseMeasurement,
  baseline: ReleaseEvidence,
  candidate: ReleaseEvidence,
  thresholds: RegressionThresholds,
): ReleaseMeasurementResult {
  const result = { measurement, baseline, candidate }
  const insufficient = [baseline, candidate].some((side) => side.coverage < thresholds.minCoverage)
    ? 'coverage'
    : [baseline, candidate].some((side) => side.invocations < thresholds.minInvocations)
      ? 'volume'
      : null
  if (insufficient || baseline.value === null || candidate.value === null)
    return {
      ...result,
      outcome: 'insufficient',
      insufficient: insufficient ?? 'volume',
      change: null,
    }
  const absolute = candidate.value - baseline.value
  const relative = baseline.value === 0 ? null : absolute / baseline.value
  const limit = thresholds[measurement]
  const scale = Math.max(Math.abs(baseline.value), Math.abs(candidate.value))
  const relativeScale = scale / Math.abs(baseline.value)
  const exceeds = (sign: 1 | -1) =>
    meets(sign * absolute, limit.absolute, scale) &&
    (relative === null ? sign === 1 : meets(sign * relative, limit.relative, relativeScale))
  const outcome = exceeds(1) ? 'regressed' : exceeds(-1) ? 'improved' : 'stable'
  return { ...result, outcome, insufficient: null, change: { absolute, relative } }
}

const MEASUREMENTS = ['http5xxRate', 'failureRate', 'meanWallMs'] as const

/**
 * Compares a baseline window served only by one release with a later candidate window served
 * only by another, for one Organization, service and environment. Release attribution comes
 * from versioned samples or server-recorded rollouts, never from timing alone. Evidence that
 * cannot be attributed or that contradicts itself returns `invalid`; thin evidence returns
 * `insufficient` measurements. Throws `RangeError` only for invalid thresholds.
 */
export function compareReleases(input: ReleaseComparisonInput): ReleaseComparison {
  const thresholds = regressionThresholds(input.thresholds)
  try {
    const scope = {
      orgId: identifier(input.scope.orgId),
      service: identifier(input.scope.service),
      environment: identifier(input.scope.environment),
    }
    const releases = {
      baseline: identifier(input.baseline.release),
      candidate: identifier(input.candidate.release),
    }
    const baselineWindow = interval(input.baseline)
    const candidateWindow = interval(input.candidate)
    if (baselineWindow.end > candidateWindow.start) throw new Invalid('overlapping-windows')
    if (releases.baseline === releases.candidate) throw new Invalid('same-release')
    if (input.samples.length > MAX_RELEASE_SAMPLES) throw new Invalid('too-many-samples')
    const buckets = input.samples.map((sample) => bucket(sample, scope))
    const baselineBuckets = windowBuckets(buckets, baselineWindow, releases.baseline)
    const candidateBuckets = windowBuckets(buckets, candidateWindow, releases.candidate)
    if (input.deployments) {
      checkTransition(input.deployments, [baselineWindow, candidateWindow], releases)
    } else if (
      [...baselineBuckets, ...candidateBuckets].some((item) => item.releases === undefined)
    ) {
      throw new Invalid('unidentified-release')
    }
    const measurements = MEASUREMENTS.map((measurement) =>
      compareMeasurement(
        measurement,
        evidence(baselineBuckets, baselineWindow, measurement),
        evidence(candidateBuckets, candidateWindow, measurement),
        thresholds,
      ),
    ) as [ReleaseMeasurementResult, ReleaseMeasurementResult, ReleaseMeasurementResult]
    const regressed = measurements
      .filter((item) => item.outcome === 'regressed')
      .map((item) => item.measurement)
    const status = regressed.length
      ? 'regression'
      : measurements.every((item) => item.outcome !== 'insufficient')
        ? 'clean'
        : 'inconclusive'
    return {
      status,
      scope,
      releases,
      windows: {
        baseline: { start: input.baseline.start, end: input.baseline.end },
        candidate: { start: input.candidate.start, end: input.candidate.end },
      },
      regressed,
      measurements,
    }
  } catch (error) {
    if (error instanceof Invalid) return { status: 'invalid', reason: error.reason }
    throw error
  }
}
