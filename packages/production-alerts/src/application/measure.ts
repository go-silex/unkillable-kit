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
    served.every(
      ([release, count]) =>
        count === 0 ||
        (own('http5xx', release) !== undefined &&
          own('failures', release) !== undefined &&
          (own('coverage', release) ?? own('coverage', null)) !== undefined),
    )
  return { contradictory, attributed }
}

/** Values of one window per metric and raw release label; `conflict` marks contradictory duplicates. */
function groupPoints(telemetry: TargetTelemetry, end: number) {
  const byRelease: ByRelease = new Map()
  let conflict = false
  let unnamed = false
  for (const point of telemetry.points) {
    if (point.end !== end) continue
    if (!point.named) unnamed = true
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
  return { byRelease, conflict, unnamed }
}

/**
 * The single evidence of one window, per release, shared by incident measurement and release
 * samples. Releases are distinct per raw `service.version` label and never merge.
 * - `missing`: no coverage, coverage 0, no invocations, contradictory duplicates, or a release
 *   reporting more errors than its invocations.
 * - `complete`: full coverage; every release that served traffic reports its own counters and
 *   coverage (its own or one without a release); no error count lacks its release's invocations;
 *   every label is absent or a token; within the read limit.
 * - `partial` otherwise.
 * Error counts only include releases with their own invocations, so partial counts are lower
 * bounds of attributable errors and never exceed the invocations.
 */
function windowEvidence(telemetry: TargetTelemetry, end: number) {
  const { byRelease, conflict, unnamed } = groupPoints(telemetry, end)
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
  return { state, byRelease, coverage, invocations, http5xx, failures, unnamed }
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
 * One observed window for the release comparison. `releases` lists the releases that served
 * traffic (none for a quiet window), or is `null` when one of them is unnamed or not a token, so
 * no release change can be told across it. Only `comparable` (complete) windows enter the
 * comparison; the others still mark release changes.
 */
export type ObservedWindow = {
  releases: string[] | null
  comparable: boolean
  sample: ReleaseSample
}

/**
 * The release comparison observation of one window, or `undefined` when the window reported no
 * invocations. Releases come from the points' `service.version`, never from logs.
 */
export function releaseSample(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ObservedWindow | undefined {
  const evidence = windowEvidence(telemetry, end)
  const { byRelease, invocations } = evidence
  const served = byRelease.get('invocations')
  if (!served || invocations === undefined) return undefined
  const active = [...served].filter(([, count]) => count > 0)
  const named = !evidence.unnamed && active.every(([release]) => release !== null)
  const releases = named ? active.map(([release]) => release as string) : null
  const wall = byRelease.get('wallMs')
  // A release without its own wall time leaves the window's mean unknown, never zero.
  const weighted = active.reduce(
    (total, [release, count]) => total + (wall?.get(release) ?? Number.NaN) * count,
    0,
  )
  const wallMs = invocations > 0 && !Number.isNaN(weighted) ? weighted / invocations : null
  return {
    releases,
    comparable: evidence.state === 'complete' && releases !== null,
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
      releases: releases ?? [],
    },
  }
}
