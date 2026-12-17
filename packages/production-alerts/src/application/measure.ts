import type { Coverage, ScopeMeasurement, SeriesMeasurement } from '../incident-policy'
import type { ReleaseSample } from '../regression-types'
import { type ApplicationTarget, WINDOW_MS } from './config'
import type { MetricKey, TargetTelemetry } from './telemetry'

type ByRelease = Map<MetricKey, Map<string | null, number>>

/**
 * Error counts attributed to the releases that reported their own invocations, so each count is
 * bounded by the traffic it belongs to. A missing counter adds nothing: it is required, and the
 * window is not complete without it, only where the release had traffic.
 */
function attributedSum(byRelease: ByRelease, key: 'http5xx' | 'failures') {
  const counts = byRelease.get(key)
  let total = 0
  for (const [release] of byRelease.get('invocations') ?? []) total += counts?.get(release) ?? 0
  return total
}

/**
 * Whether a release reports more errors than its invocations (`contradictory`), and whether every
 * release seen in the window is accounted for (`attributed`): any release with a point, except
 * the shared coverage without a release, reports its own invocations and coverage (its own or the
 * shared one), and its counters when it had traffic.
 */
function attribution(byRelease: ByRelease) {
  const own = (key: MetricKey, release: string | null) => byRelease.get(key)?.get(release)
  const contradictory = [...(byRelease.get('invocations') ?? [])].some(
    ([release, count]) =>
      (own('http5xx', release) ?? 0) > count || (own('failures', release) ?? 0) > count,
  )
  const seen = new Set<string | null>()
  for (const [key, values] of byRelease)
    for (const release of values.keys())
      if (key !== 'coverage' || release !== null) seen.add(release)
  // A release seen without its invocations may have served unmeasured traffic.
  const unaccounted = [...seen].some((release) => own('invocations', release) === undefined)
  const attributed =
    !unaccounted &&
    [...seen].every((release) => {
      const count = own('invocations', release) ?? 0
      return (
        (own('coverage', release) ?? own('coverage', null)) !== undefined &&
        (count === 0 ||
          (own('http5xx', release) !== undefined && own('failures', release) !== undefined))
      )
    })
  return { contradictory, unaccounted, attributed }
}

/** Values of one window per metric and raw release label; `conflict` marks contradictory duplicates. */
function groupPoints(telemetry: TargetTelemetry, end: number) {
  const byRelease: ByRelease = new Map()
  let conflict = false
  const invalid = new Set<string | null>()
  for (const point of telemetry.points) {
    if (point.end !== end) continue
    if (!point.named) invalid.add(point.release)
    let values = byRelease.get(point.key)
    if (!values) {
      values = new Map()
      byRelease.set(point.key, values)
    }
    const previous = values.get(point.release)
    // A retried export can store the same point twice; different values cannot both be right.
    if (previous !== undefined && previous !== point.value) conflict = true
    values.set(point.release, point.value)
  }
  return { byRelease, conflict, invalid }
}

/** Whether a release reported positive invocations, HTTP 5xx or failures in the window. */
function signalled(byRelease: ByRelease, release: string | null): boolean {
  return (['invocations', 'http5xx', 'failures'] as const).some(
    (key) => (byRelease.get(key)?.get(release) ?? 0) > 0,
  )
}

/**
 * The single evidence of one window, per release, shared by incident measurement and release
 * samples. Releases are distinct per raw `service.version` label and never merge.
 * - `missing`: no coverage, coverage 0, no invocations, contradictory duplicates, a release
 *   reporting more errors than its invocations, or totals beyond the safe-integer range.
 * - `complete`: full coverage; every release seen in the window is accounted for (see
 *   `attribution`); every release with traffic or errors has a token label or none; within the
 *   read limit.
 * - `partial` otherwise.
 * Error counts only include releases with their own invocations, so partial counts are lower
 * bounds of attributable errors and never exceed the invocations.
 */
function windowEvidence(telemetry: TargetTelemetry, end: number) {
  const { byRelease, conflict, invalid } = groupPoints(telemetry, end)
  // A non-token label matters only where it carries traffic or errors that must be named.
  const unnamed = [...invalid].some((release) => signalled(byRelease, release))
  const { contradictory, unaccounted, attributed } = attribution(byRelease)
  const coverageValues = byRelease.get('coverage')
  const coverage = coverageValues ? Math.min(...coverageValues.values()) : undefined
  const served = byRelease.get('invocations')
  const invocations = served ? [...served.values()].reduce((a, b) => a + b, 0) : undefined
  const http5xx = attributedSum(byRelease, 'http5xx')
  const failures = attributedSum(byRelease, 'failures')
  const cut = telemetry.pointsUntil !== null && end >= telemetry.pointsUntil
  // Safe points can still add up past the range the incident policy accepts.
  const unsafe = ![invocations ?? 0, http5xx, failures].every(Number.isSafeInteger)
  let state: Coverage | 'missing' = 'partial'
  if (conflict || contradictory || unsafe || !coverage || invocations === undefined)
    state = 'missing'
  else if (coverage >= 1 && attributed && !unnamed && !cut) state = 'complete'
  return {
    state,
    byRelease,
    unaccounted,
    invalid,
    coverage,
    invocations,
    http5xx,
    failures,
  }
}

/**
 * Builds the measurement of one target for `[end - 5 min, end)` from its window evidence.
 * Exceptions are complete only on complete series data, for a target that declares its exception
 * stream complete, when no `kit.exception` record of the window was rejected.
 */
export function measureWindow(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ScopeMeasurement {
  const eventsCut = telemetry.occurrencesUntil !== null && end > telemetry.occurrencesUntil
  const dropped = telemetry.rejectedAt.some(
    (time) => time === null || (time >= end - WINDOW_MS && time < end),
  )
  const evidence = windowEvidence(telemetry, end)
  const { invocations = 0, http5xx, failures } = evidence
  let series: SeriesMeasurement
  if (evidence.state === 'missing') series = { coverage: 'missing' }
  else series = { coverage: evidence.state, invocations, http5xx, failures }
  const exceptions: Coverage =
    series.coverage === 'complete' && target.exceptions === 'complete' && !eventsCut && !dropped
      ? 'complete'
      : 'partial'
  return {
    orgId: target.orgId,
    service: target.service,
    environment: target.environment,
    series,
    exceptions,
  }
}

/**
 * Which releases a window shows:
 * - `unknown`: the window is `missing` (no or zero coverage, no invocations, conflicting
 *   duplicates, more errors than invocations, unsafe totals), a release is seen without its
 *   invocations, or a release with traffic or errors has no `service.version` or a non-token one;
 * - otherwise the sorted releases with positive invocations, HTTP 5xx or failures, so a release
 *   seen only through its errors still counts. Only a complete window without traffic lists none;
 *   any other window without a release is unknown.
 */
type Membership = readonly string[] | 'unknown'

/**
 * One observed window for the release comparison. Every window marks release changes through its
 * membership; only `sample` of a complete window with known membership enters the comparison.
 */
export type ObservedWindow = { membership: Membership; sample?: ReleaseSample }

function membershipOf(evidence: ReturnType<typeof windowEvidence>): Membership {
  // The shared verdict decides what was measured: a missing window is never quiet.
  if (evidence.state === 'missing' || evidence.unaccounted) return 'unknown'
  const { byRelease, invalid } = evidence
  const members = new Set<string | null>()
  for (const values of byRelease.values())
    for (const release of values.keys()) if (signalled(byRelease, release)) members.add(release)
  // Quiet is a positive claim: only a fully measured window shows no traffic.
  if (members.size === 0 && evidence.state !== 'complete') return 'unknown'
  const named: string[] = []
  for (const release of members) {
    if (release === null || invalid.has(release)) return 'unknown'
    named.push(release)
  }
  return named.sort()
}

/** The release comparison observation of one window. Releases come from metric points only. */
export function releaseSample(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ObservedWindow {
  const evidence = windowEvidence(telemetry, end)
  const membership = membershipOf(evidence)
  const { byRelease, invocations } = evidence
  if (membership === 'unknown' || evidence.state !== 'complete' || invocations === undefined)
    return { membership }
  const wall = byRelease.get('wallMs')
  // A release without its own wall time leaves the window's mean unknown, never zero.
  const weighted = membership.reduce(
    (total, release) =>
      total +
      (wall?.get(release) ?? Number.NaN) * (byRelease.get('invocations')?.get(release) ?? 0),
    0,
  )
  const wallMs = invocations > 0 && !Number.isNaN(weighted) ? weighted / invocations : null
  return {
    membership,
    sample: {
      orgId: target.orgId,
      service: target.service,
      environment: target.environment,
      start: new Date(end - WINDOW_MS).toISOString(),
      end: new Date(end).toISOString(),
      invocations,
      http5xx: evidence.http5xx,
      failures: evidence.failures,
      wallMs,
      coverage: evidence.coverage ?? 0,
      releases: [...membership],
    },
  }
}
