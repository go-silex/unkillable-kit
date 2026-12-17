import type { Coverage, ScopeMeasurement, SeriesMeasurement } from '../incident-policy'
import type { ReleaseSample } from '../regression-types'
import { type ApplicationTarget, WINDOW_MS } from './config'
import type { MetricKey, TargetTelemetry } from './telemetry'

type ByRelease = Map<MetricKey, Map<string | null, number>>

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

/**
 * The single validity verdict of one window, shared by incident measurement and release samples.
 * - `missing`: no coverage, coverage 0, no invocations, contradictory duplicates, or a release
 *   reporting more errors than invocations.
 * - `complete`: full coverage, and every release that served traffic reports its own counters and
 *   coverage (its own or one without a release), within the read limit.
 * - `partial` otherwise: counts are lower bounds.
 */
function windowEvidence(telemetry: TargetTelemetry, end: number) {
  const byRelease: ByRelease = new Map()
  let conflict = false
  for (const point of telemetry.points) {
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
  const { contradictory, attributed } = attribution(byRelease)
  const coverageValues = byRelease.get('coverage')
  const coverage = coverageValues ? Math.min(...coverageValues.values()) : undefined
  const invocations = sum('invocations')
  const http5xx = sum('http5xx')
  const failures = sum('failures')
  const cut = telemetry.pointsUntil !== null && end >= telemetry.pointsUntil
  let state: Coverage | 'missing' = 'partial'
  if (conflict || contradictory || !coverage || coverage <= 0 || invocations === undefined)
    state = 'missing'
  else if (coverage >= 1 && http5xx !== undefined && failures !== undefined && attributed && !cut)
    state = 'complete'
  return { state, byRelease, coverage, invocations, http5xx, failures }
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
  const { invocations = 0, http5xx, failures } = evidence
  let series: SeriesMeasurement
  if (evidence.state === 'missing') series = { coverage: 'missing' }
  else if (evidence.state === 'complete')
    series = { coverage: 'complete', invocations, http5xx: http5xx ?? 0, failures: failures ?? 0 }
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
  // Only complete windows: each served release reported its own counters, so none is pooled in.
  const evidence = windowEvidence(telemetry, end)
  const { byRelease, coverage, invocations } = evidence
  const served = byRelease.get('invocations')
  if (evidence.state !== 'complete' || !served || invocations === undefined || !coverage)
    return undefined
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
    http5xx: evidence.http5xx ?? null,
    failures: evidence.failures ?? null,
    wallMs,
    coverage,
    releases,
  }
}
