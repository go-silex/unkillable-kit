// Public contract and thresholds of the release comparison in ./regression.

import type { IncidentScope, TimeRange } from './incident-groups'

export const MAX_RELEASE_SAMPLES = 2_000
export const MAX_RELEASE_DEPLOYMENTS = 100

export type ReleaseScope = IncidentScope

export type ReleaseWindow = TimeRange

/**
 * One aggregate bucket. `null` means the measurement was not collected, never zero.
 * `coverage` is the fraction of the bucket's telemetry that was observed (0–1).
 * `releases` lists the versions the server attributed to the bucket's invocations, empty
 * only for a bucket without invocations; omit it for unversioned aggregates.
 */
export type ReleaseSample = ReleaseScope &
  ReleaseWindow & {
    invocations: number
    http5xx: number | null
    failures: number | null
    wallMs: number | null
    coverage: number
    releases?: readonly string[]
  }

/**
 * A server-recorded release transition: `from` serves until `startedAt`, traffic can be mixed
 * until `completedAt`, then `to` serves until the next transition starts.
 */
export type ReleaseDeployment = { from: string; to: string; startedAt: string; completedAt: string }

export type ChangeThreshold = { absolute: number; relative: number }

export type RegressionThresholds = {
  /** Minimum invocations per window for each measurement. */
  minInvocations: number
  /** Minimum observed fraction of each window for each measurement (0–1). */
  minCoverage: number
  http5xxRate: ChangeThreshold
  failureRate: ChangeThreshold
  /** `absolute` is in milliseconds. */
  meanWallMs: ChangeThreshold
}

export const DEFAULT_REGRESSION_THRESHOLDS: RegressionThresholds = Object.freeze({
  minInvocations: 500,
  minCoverage: 0.9,
  http5xxRate: Object.freeze({ absolute: 0.01, relative: 0.5 }),
  failureRate: Object.freeze({ absolute: 0.01, relative: 0.5 }),
  meanWallMs: Object.freeze({ absolute: 100, relative: 0.25 }),
})

export type RegressionThresholdsInput = Partial<
  Pick<RegressionThresholds, 'minInvocations' | 'minCoverage'>
> & {
  http5xxRate?: Partial<ChangeThreshold>
  failureRate?: Partial<ChangeThreshold>
  meanWallMs?: Partial<ChangeThreshold>
}

export type ReleaseComparisonInput = {
  scope: ReleaseScope
  baseline: ReleaseWindow & { release: string }
  candidate: ReleaseWindow & { release: string }
  samples: readonly ReleaseSample[]
  /** Server-recorded transitions covering both windows for this service and environment;
   * omit only for versioned samples. */
  deployments?: readonly ReleaseDeployment[]
  thresholds?: RegressionThresholdsInput
}

/** Every compared measurement, in result order. */
export const MEASUREMENTS = ['http5xxRate', 'failureRate', 'meanWallMs'] as const

export type ReleaseMeasurement = (typeof MEASUREMENTS)[number]

export type ReleaseEvidence = {
  /** Invocations in buckets where the measurement was collected. */
  invocations: number
  /** Observed fraction of the window for this measurement. */
  coverage: number
  /** Volume-weighted value; `null` when no invocation carries it. */
  value: number | null
}

export type ReleaseMeasurementResult = {
  measurement: ReleaseMeasurement
  outcome: 'regressed' | 'stable' | 'improved' | 'insufficient'
  insufficient: 'volume' | 'coverage' | null
  baseline: ReleaseEvidence
  candidate: ReleaseEvidence
  /** Candidate minus baseline; `relative` is `null` for a zero baseline. */
  change: { absolute: number; relative: number | null } | null
}

export type ReleaseInvalidReason =
  | 'invalid-identifier'
  | 'invalid-window'
  | 'overlapping-windows'
  | 'same-release'
  | 'too-many-samples'
  | 'too-many-deployments'
  | 'scope-mismatch'
  | 'contradictory-sample'
  | 'sample-crosses-window'
  | 'overlapping-samples'
  | 'mixed-version'
  | 'unidentified-release'
  | 'contradictory-deployments'
  | 'window-outside-release'
  | 'non-adjacent-releases'
  | 'release-mismatch'

export type ReleaseComparison =
  | { status: 'invalid'; reason: ReleaseInvalidReason }
  | {
      /** `regression`: at least one measurement regressed on sufficient evidence.
       * `clean`: every measurement had sufficient evidence and none regressed. */
      status: 'regression' | 'clean' | 'inconclusive'
      scope: ReleaseScope
      releases: { baseline: string; candidate: string }
      windows: { baseline: ReleaseWindow; candidate: ReleaseWindow }
      regressed: readonly ReleaseMeasurement[]
      measurements: readonly [
        ReleaseMeasurementResult,
        ReleaseMeasurementResult,
        ReleaseMeasurementResult,
      ]
    }

function changeThreshold(
  value: Partial<ChangeThreshold> | undefined,
  fallback: ChangeThreshold,
  name: string,
): ChangeThreshold {
  const absolute = value?.absolute ?? fallback.absolute
  const relative = value?.relative ?? fallback.relative
  if (!Number.isFinite(absolute) || absolute <= 0)
    throw new RangeError(`${name}.absolute must be a positive finite number`)
  if (!Number.isFinite(relative) || relative < 0)
    throw new RangeError(`${name}.relative must be a finite number of at least 0`)
  return { absolute, relative }
}

/** Fills omitted thresholds with defaults; throws `RangeError` on an invalid value. */
export function regressionThresholds(input: RegressionThresholdsInput = {}): RegressionThresholds {
  const defaults = DEFAULT_REGRESSION_THRESHOLDS
  const minInvocations = input.minInvocations ?? defaults.minInvocations
  const minCoverage = input.minCoverage ?? defaults.minCoverage
  if (!Number.isSafeInteger(minInvocations) || minInvocations < 1)
    throw new RangeError('minInvocations must be a positive integer')
  if (!Number.isFinite(minCoverage) || minCoverage <= 0 || minCoverage > 1)
    throw new RangeError('minCoverage must be greater than 0 and at most 1')
  return {
    minInvocations,
    minCoverage,
    http5xxRate: changeThreshold(input.http5xxRate, defaults.http5xxRate, 'http5xxRate'),
    failureRate: changeThreshold(input.failureRate, defaults.failureRate, 'failureRate'),
    meanWallMs: changeThreshold(input.meanWallMs, defaults.meanWallMs, 'meanWallMs'),
  }
}
