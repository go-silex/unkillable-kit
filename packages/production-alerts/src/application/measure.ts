import type { Coverage, ScopeMeasurement, SeriesMeasurement } from '../incident-policy'
import type { ReleaseSample } from '../regression-types'
import { type ApplicationTarget, WINDOW_MS } from './config'
import type { MetricKey, Point, TargetTelemetry } from './telemetry'

/** Values of one window per metric and release; `conflict` marks contradictory duplicates. */
function windowPoints(points: readonly Point[], end: number) {
  const byRelease = new Map<MetricKey, Map<string | null, number>>()
  let conflict = false
  for (const point of points) {
    if (point.end !== end) continue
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
  const sum = (key: MetricKey) => {
    const values = byRelease.get(key)
    return values ? [...values.values()].reduce((a, b) => a + b, 0) : undefined
  }
  const values = byRelease.get('coverage')
  const coverage = values ? Math.min(...values.values()) : undefined
  // Every release that served traffic must report its own counters (and coverage, or a coverage
  // point without a release): pooled counts would otherwise hide an unmeasured release.
  const has = (key: MetricKey, release: string | null) => byRelease.get(key)?.has(release) === true
  const served = [...(byRelease.get('invocations') ?? [])].filter(([, count]) => count > 0)
  const everyRelease = served.every(
    ([release]) =>
      has('http5xx', release) &&
      has('failures', release) &&
      (has('coverage', release) || has('coverage', null)),
  )
  return { byRelease, conflict, coverage, sum, everyRelease }
}

/**
 * Builds the measurement of one target for `[end - 5 min, end)`. Missing coverage, coverage 0 or
 * missing invocations is `missing`; coverage below 1 or a missing counter is `partial`, whose
 * counts are lower bounds; contradictory duplicates are `missing`. Exceptions are complete only
 * on complete series data, for a target that declares its exception stream complete.
 */
export function measureWindow(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ScopeMeasurement {
  const pointsCut = telemetry.pointsUntil !== null && end >= telemetry.pointsUntil
  const eventsCut = telemetry.occurrencesUntil !== null && end > telemetry.occurrencesUntil
  const { conflict, coverage, sum, everyRelease } = windowPoints(telemetry.points, end)
  const invocations = sum('invocations')
  const http5xx = sum('http5xx')
  const failures = sum('failures')
  let series: SeriesMeasurement
  if (conflict || coverage === undefined || coverage <= 0 || invocations === undefined)
    series = { coverage: 'missing' }
  else if (
    coverage >= 1 &&
    http5xx !== undefined &&
    failures !== undefined &&
    everyRelease &&
    !pointsCut
  )
    series = { coverage: 'complete', invocations, http5xx, failures }
  else series = { coverage: 'partial', invocations, http5xx: http5xx ?? 0, failures: failures ?? 0 }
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
 * Release comparison sample of one window, or `undefined` when it was not measured. Releases
 * come from the points' `service.version`, never from logs; a window served by several releases
 * lists them all.
 */
export function releaseSample(
  target: ApplicationTarget,
  telemetry: TargetTelemetry,
  end: number,
): ReleaseSample | undefined {
  if (telemetry.pointsUntil !== null && end >= telemetry.pointsUntil) return undefined
  const { byRelease, conflict, coverage, sum } = windowPoints(telemetry.points, end)
  const served = byRelease.get('invocations')
  const invocations = sum('invocations')
  if (conflict || coverage === undefined || !served || invocations === undefined) return undefined
  const active = [...served].filter(([, count]) => count > 0)
  // Every served release must be known: an unversioned point cannot be attributed.
  if (active.some(([release]) => release === null)) return undefined
  const releases = active.map(([release]) => release as string)
  const wall = byRelease.get('wallMs')
  // A release without its own wall time leaves the window's mean unknown, never zero.
  const weighted = active.reduce(
    (total, [release, count]) => total + (wall?.get(release) ?? Number.NaN) * count,
    0,
  )
  const wallMs = invocations > 0 && !Number.isNaN(weighted) ? weighted / invocations : null
  return {
    orgId: target.orgId,
    service: target.service,
    environment: target.environment,
    start: new Date(end - WINDOW_MS).toISOString(),
    end: new Date(end).toISOString(),
    invocations,
    http5xx: sum('http5xx') ?? null,
    failures: sum('failures') ?? null,
    wallMs,
    coverage,
    releases,
  }
}
