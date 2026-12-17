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
 * Whether a release reports more errors than its invocations (`contradictory`); whether every
 * release with a point, except the shared coverage without a release, reports its own
 * invocations and coverage, its own or the shared one (`covered`); and whether each one with
 * traffic also reports its own counters (`attributed`).
 */
function attribution(byRelease: ByRelease) {
  const own = (key: MetricKey, release: string | null) => byRelease.get(key)?.get(release)
  const contradictory = [...(byRelease.get('invocations') ?? [])].some(
    ([release, count]) =>
      (own('http5xx', release) ?? 0) > count || (own('failures', release) ?? 0) > count,
  )
  const releases = new Set<string | null>()
  for (const [key, values] of byRelease)
    for (const release of values.keys())
      if (key !== 'coverage' || release !== null) releases.add(release)
  const covered = [...releases].every(
    (release) =>
      own('invocations', release) !== undefined &&
      (own('coverage', release) ?? own('coverage', null)) !== undefined,
  )
  const attributed =
    covered &&
    [...releases].every(
      (release) =>
        own('invocations', release) === 0 ||
        (own('http5xx', release) !== undefined && own('failures', release) !== undefined),
    )
  return { contradictory, covered, attributed }
}

const SIGNALS: Record<string, true> = { invocations: true, http5xx: true, failures: true }

/**
 * Values of one window per metric and raw release label; `conflict` marks contradictory
 * duplicates. `seen` keeps every token release with a positive counter on any point, duplicates
 * included, so evidence of a release is never lost; `unnamed` and `anonymous` mark traffic or
 * errors under a non-token label or without a label.
 */
function groupPoints(telemetry: TargetTelemetry, end: number) {
  const byRelease: ByRelease = new Map()
  const seen = new Set<string>()
  const flags = { conflict: false, unnamed: false, anonymous: false }
  for (const point of telemetry.points) {
    if (point.end !== end) continue
    if (SIGNALS[point.key] && point.value > 0) noteSignal(point, seen, flags)
    let values = byRelease.get(point.key)
    if (!values) {
      values = new Map()
      byRelease.set(point.key, values)
    }
    const previous = values.get(point.release)
    // A retried export can store the same point twice; different values cannot both be right.
    if (previous !== undefined && previous !== point.value) flags.conflict = true
    values.set(point.release, point.value)
  }
  return { byRelease, seen, ...flags }
}

function noteSignal(
  point: TargetTelemetry['points'][number],
  seen: Set<string>,
  flags: { unnamed: boolean; anonymous: boolean },
) {
  if (point.release === null) flags.anonymous = true
  else if (!point.named) flags.unnamed = true
  else seen.add(point.release)
}

/** Totals of one window; `unsafe` when safe points add up past the safe-integer range. */
function totals(byRelease: ByRelease) {
  const served = byRelease.get('invocations')
  const invocations = served ? [...served.values()].reduce((a, b) => a + b, 0) : undefined
  const http5xx = attributedSum(byRelease, 'http5xx')
  const failures = attributedSum(byRelease, 'failures')
  const unsafe = ![invocations ?? 0, http5xx, failures].every(Number.isSafeInteger)
  return { invocations, http5xx, failures, unsafe }
}

/**
 * The single evidence of one window, per release, shared by incident measurement and release
 * samples. Releases are distinct per raw `service.version` label and never merge.
 * - `missing`: no coverage, coverage 0, no invocations, contradictory duplicates, a release
 *   reporting more errors than its invocations, or totals beyond the safe-integer range.
 * - `measured`: not missing, full coverage, every release `covered` (see `attribution`), no
 *   traffic or errors under a non-token label, no point of the window rejected by the evaluator
 *   or by the receiver, within the read limit.
 * - `complete`: measured, and every release with traffic reports its own counters.
 * - `partial` otherwise.
 * `seen` lists the token releases with traffic or errors on any accepted or rejected point,
 * whatever the state; `exact` tells that they are all the releases of a measured window.
 * Error counts only include releases with their own invocations, so partial counts are lower
 * bounds of attributable errors and never exceed the invocations.
 */
function windowEvidence(telemetry: TargetTelemetry, end: number) {
  const { byRelease, seen, conflict, unnamed, anonymous } = groupPoints(telemetry, end)
  const rejected = telemetry.rejectedPoints.filter(
    (point) => point.end === null || point.end === end,
  )
  for (const point of rejected) if (point.signal && point.release) seen.add(point.release)
  const { contradictory, covered, attributed } = attribution(byRelease)
  const coverageValues = byRelease.get('coverage')
  const coverage = coverageValues ? Math.min(...coverageValues.values()) : undefined
  const { invocations, http5xx, failures, unsafe } = totals(byRelease)
  // Points cut by the read limit or rejected by the receiver: the window may hold any release.
  const cut =
    (telemetry.pointsUntil !== null && end >= telemetry.pointsUntil) ||
    telemetry.lostWindows.some((lost) => end >= lost.from && end <= lost.to)
  const missing = conflict || contradictory || unsafe || !coverage || invocations === undefined
  const measured = !missing && coverage >= 1 && covered && !unnamed && rejected.length === 0 && !cut
  let state: Coverage | 'missing' = 'partial'
  if (missing) state = 'missing'
  else if (measured && attributed) state = 'complete'
  return {
    state,
    byRelease,
    seen: [...seen].sort(),
    exact: measured && !anonymous,
    unread: cut,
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
 * One observed window for the release comparison:
 * - `seen`: the sorted token releases with traffic or errors, never dropped, even when the
 *   window is incomplete, so a foreign release always ends a zone;
 * - `exact`: `seen` is every release of a measured window (see `windowEvidence`); a window
 *   without a release is quiet only when exact.
 * - `unread`: rows of the window were not read or not stored, so `seen` bounds nothing.
 * Only `sample` of a complete, exact window enters the comparison.
 */
export type ObservedWindow = {
  seen: readonly string[]
  exact: boolean
  /** Rows of this window lay beyond the read limit or were rejected by the receiver. */
  unread: boolean
  sample?: ReleaseSample
}

/** The release comparison observation of one window. Releases come from metric points only. */
export function releaseSample(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ObservedWindow {
  const evidence = windowEvidence(telemetry, end)
  const { byRelease, invocations, seen, exact, unread } = evidence
  if (!exact || evidence.state !== 'complete' || invocations === undefined)
    return { seen, exact, unread }
  const wall = byRelease.get('wallMs')
  // A release without its own wall time leaves the window's mean unknown, never zero.
  const weighted = seen.reduce(
    (total, release) =>
      total +
      (wall?.get(release) ?? Number.NaN) * (byRelease.get('invocations')?.get(release) ?? 0),
    0,
  )
  const wallMs = invocations > 0 && !Number.isNaN(weighted) ? weighted / invocations : null
  return {
    seen,
    exact,
    unread,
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
      releases: [...seen],
    },
  }
}
