import type { Coverage, ScopeMeasurement, SeriesMeasurement } from '../incident-policy'
import type { ReleaseSample } from '../regression-types'
import { type ApplicationTarget, WINDOW_MS } from './config'
import type { MetricKey, TargetTelemetry } from './telemetry'

type ByRelease = Map<MetricKey, Map<string | null, number>>

/**
 * Error counts attributed to the releases that reported their own invocations, so each count is
 * bounded by the traffic it belongs to; `undefined` when no such release reported the counter.
 */
function attributedSum(byRelease: ByRelease, key: 'http5xx' | 'failures') {
  const counts = byRelease.get(key)
  let total: number | undefined
  for (const [release] of byRelease.get('invocations') ?? []) {
    const count = counts?.get(release)
    if (count !== undefined) total = (total ?? 0) + count
  }
  return total
}

/**
 * Whether a release reports more errors than its invocations (`contradictory`), and whether every
 * error count belongs to a release with invocations and every serving release has its own
 * counters and coverage (`attributed`).
 */
function attribution(byRelease: ByRelease) {
  const own = (key: MetricKey, release: string | null) => byRelease.get(key)?.get(release)
  const served = [...(byRelease.get('invocations') ?? [])]
  const contradictory = served.some(
    ([release, count]) =>
      (own('http5xx', release) ?? 0) > count || (own('failures', release) ?? 0) > count,
  )
  // Errors of a release that reported no invocations cannot be attributed to any served release.
  const orphan = (['http5xx', 'failures'] as const).some((key) =>
    [...(byRelease.get(key) ?? [])].some(
      ([release, count]) => count > 0 && own('invocations', release) === undefined,
    ),
  )
  const attributed =
    !orphan &&
    // Every reported release needs coverage, even without traffic: another release's coverage
    // says nothing about it. Counters are required only where there was traffic.
    served.every(
      ([release, count]) =>
        (own('coverage', release) ?? own('coverage', null)) !== undefined &&
        (count === 0 ||
          (own('http5xx', release) !== undefined && own('failures', release) !== undefined)),
    )
  return { contradictory, attributed }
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
 * - `missing`: no coverage, coverage 0, no invocations, contradictory duplicates, or a release
 *   reporting more errors than its invocations.
 * - `complete`: full coverage; every release that served traffic reports its own counters and
 *   coverage (its own or one without a release); no error count lacks its release's invocations;
 *   every release with traffic or errors has a token label or none; within the read limit.
 * - `partial` otherwise.
 * Error counts only include releases with their own invocations, so partial counts are lower
 * bounds of attributable errors and never exceed the invocations.
 */
function windowEvidence(telemetry: TargetTelemetry, end: number) {
  const { byRelease, conflict, invalid } = groupPoints(telemetry, end)
  // A non-token label matters only where it carries traffic or errors that must be named.
  const unnamed = [...invalid].some((release) => signalled(byRelease, release))
  const { contradictory, attributed } = attribution(byRelease)
  const coverageValues = byRelease.get('coverage')
  const coverage = coverageValues ? Math.min(...coverageValues.values()) : undefined
  const served = byRelease.get('invocations')
  const invocations = served ? [...served.values()].reduce((a, b) => a + b, 0) : undefined
  const http5xx = attributedSum(byRelease, 'http5xx')
  const failures = attributedSum(byRelease, 'failures')
  const cut = telemetry.pointsUntil !== null && end >= telemetry.pointsUntil
  let state: Coverage | 'missing' = 'partial'
  if (conflict || contradictory || !coverage || invocations === undefined) state = 'missing'
  else if (
    coverage >= 1 &&
    http5xx !== undefined &&
    failures !== undefined &&
    attributed &&
    !unnamed &&
    !cut
  )
    state = 'complete'
  return { state, byRelease, conflict, invalid, coverage, invocations, http5xx, failures }
}

/**
 * Builds the measurement of one target for `[end - 5 min, end)` from its window evidence.
 * Exceptions are complete only on complete series data, for a target that declares its exception
 * stream complete.
 */
export function measureWindow(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ScopeMeasurement {
  const eventsCut = telemetry.occurrencesUntil !== null && end > telemetry.occurrencesUntil
  const evidence = windowEvidence(telemetry, end)
  const { invocations = 0, http5xx = 0, failures = 0 } = evidence
  let series: SeriesMeasurement
  if (evidence.state === 'missing') series = { coverage: 'missing' }
  else series = { coverage: evidence.state, invocations, http5xx, failures }
  const exceptions: Coverage =
    series.coverage === 'complete' && target.exceptions === 'complete' && !eventsCut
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
 *   duplicates, more errors than invocations), or a release with traffic or errors has no
 *   `service.version` or a non-token one;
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
  if (evidence.state === 'missing') return 'unknown'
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
      http5xx: evidence.http5xx ?? null,
      failures: evidence.failures ?? null,
      wallMs,
      coverage: evidence.coverage ?? 0,
      releases: [...membership],
    },
  }
}
