import type { ExceptionOccurrence, Runtime } from '../incident-groups'
import type { Coverage, ScopeMeasurement, SeriesMeasurement } from '../incident-policy'
import type { ReleaseSample } from '../regression-types'
import { type ApplicationTarget, WINDOW_MS } from './config'

/** The part of a D1 binding this module uses. */
export type AlertsD1Statement = {
  bind(...values: unknown[]): AlertsD1Statement
  first<T = unknown>(): Promise<T | null>
  run(): Promise<unknown>
  all(): Promise<unknown>
}
export type AlertsD1Database = {
  prepare(query: string): AlertsD1Statement
  batch?(statements: unknown[]): Promise<unknown>
}

export const METRICS = {
  coverage: 'cloudflare.worker.coverage',
  invocations: 'cloudflare.worker.invocations',
  http5xx: 'cloudflare.worker.http_5xx',
  failures: 'cloudflare.worker.failures',
  wallMs: 'cloudflare.worker.wall_ms',
} as const
type MetricKey = keyof typeof METRICS
const METRIC_KEYS = Object.fromEntries(
  Object.entries(METRICS).map(([key, name]) => [name, key as MetricKey]),
) as Record<string, MetricKey>
const COUNTERS: readonly MetricKey[] = ['invocations', 'http5xx', 'failures']
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const FINGERPRINT = /^[0-9a-f]{32}$/
const ERROR_TYPE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/
/** Five metrics per window over the longest lookback (2 × 180 minutes), plus duplicates. */
export const MAX_POINTS = 5 * 72 * 2

const POINTS_SQL = `SELECT metric_name AS name, metric_type AS type, temporality, value, start_at,
    recorded_at, service_version AS release
  FROM otel_metrics
  WHERE org_id = ? AND metric_name IN (?, ?, ?, ?, ?)
    AND recorded_at > ? AND recorded_at <= ? AND service_name = ?
    AND json_extract(attributes_json, '$."deployment.environment.name"') = ?
  ORDER BY recorded_at, id LIMIT ?`

const EVENTS_SQL = `SELECT observed_at, service_version AS release, error_type,
    json_extract(attributes_json, '$."kit.fingerprint"') AS fingerprint,
    json_extract(attributes_json, '$."kit.runtime"') AS runtime
  FROM otel_events
  WHERE org_id = ? AND event_name = 'kit.exception' AND observed_at >= ? AND observed_at < ?
    AND success = 0 AND service_name = ?
    AND json_extract(attributes_json, '$."deployment.environment.name"') = ?
  ORDER BY observed_at, id LIMIT ?`

type PointRow = {
  name: string
  type: string
  temporality: string | null
  value: number | null
  start_at: number | null
  recorded_at: number
  release: string | null
}
type EventRow = {
  observed_at: number
  release: string | null
  error_type: string | null
  fingerprint: unknown
  runtime: unknown
}

/** One accepted metric point; `release` is the resource `service.version`, if it is a token. */
type Point = { key: MetricKey; end: number; value: number; release: string | null }

export type TargetTelemetry = {
  points: Point[]
  /** Set when the point read was truncated: windows ending at or after it are incomplete. */
  pointsUntil: number | null
  occurrences: ExceptionOccurrence[]
  /** Set when the record read was truncated: windows ending after it are incomplete. */
  occurrencesUntil: number | null
  rejectedPoints: number
  rejectedOccurrences: number
}

function rows<T>(result: unknown): T[] {
  return ((result as { results?: T[] } | null)?.results ?? []) as T[]
}

/**
 * Reads one target's points for `(metricsFrom, to]` and its `kit.exception` records for
 * `[exceptionsFrom, to)`. Both reads are bound to the target's Organization, service and
 * environment and capped.
 */
export async function readTargetTelemetry(
  db: AlertsD1Database,
  target: ApplicationTarget,
  range: { metricsFrom: number; exceptionsFrom: number; to: number },
  maxOccurrences: number,
): Promise<TargetTelemetry> {
  const [pointResult, eventResult] = await Promise.all([
    db
      .prepare(POINTS_SQL)
      .bind(
        target.orgId,
        ...Object.values(METRICS),
        range.metricsFrom,
        range.to,
        target.service,
        target.environment,
        MAX_POINTS + 1,
      )
      .all(),
    db
      .prepare(EVENTS_SQL)
      .bind(
        target.orgId,
        range.exceptionsFrom,
        range.to,
        target.service,
        target.environment,
        maxOccurrences + 1,
      )
      .all(),
  ])
  const pointRows = rows<PointRow>(pointResult)
  const eventRows = rows<EventRow>(eventResult)
  const pointsTruncated = pointRows.length > MAX_POINTS
  const eventsTruncated = eventRows.length > maxOccurrences
  if (pointsTruncated) pointRows.length = MAX_POINTS
  if (eventsTruncated) eventRows.length = maxOccurrences

  const points: Point[] = []
  for (const row of pointRows) {
    const point = acceptPoint(row)
    if (point) points.push(point)
  }
  const occurrences: ExceptionOccurrence[] = []
  for (const row of eventRows) {
    const occurrence = acceptOccurrence(row, target)
    if (occurrence) occurrences.push(occurrence)
  }
  return {
    points,
    pointsUntil: pointsTruncated ? (pointRows.at(-1)?.recorded_at ?? null) : null,
    occurrences,
    occurrencesUntil: eventsTruncated ? (eventRows.at(-1)?.observed_at ?? null) : null,
    rejectedPoints: pointRows.length - points.length,
    rejectedOccurrences: eventRows.length - occurrences.length,
  }
}

/**
 * A point describes the aligned 5-minute window ending at its time: a delta sum starts at the
 * window start, a gauge has no start or the same one. Anything else is rejected.
 */
function acceptPoint(row: PointRow): Point | undefined {
  const key = METRIC_KEYS[row.name]
  const { recorded_at: end, value } = row
  const aligned =
    Number.isSafeInteger(end) &&
    end % WINDOW_MS === 0 &&
    (row.start_at === null || row.start_at === end - WINDOW_MS)
  if (!(key && aligned) || typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    return undefined
  const shaped = COUNTERS.includes(key)
    ? row.type === 'sum' &&
      row.temporality === 'delta' &&
      row.start_at !== null &&
      Number.isSafeInteger(value)
    : row.type === 'gauge' && (key !== 'coverage' || value <= 1)
  if (!shaped) return undefined
  const release = row.release !== null && RELEASE.test(row.release) ? row.release : null
  return { key, end, value, release }
}

function acceptOccurrence(
  row: EventRow,
  target: ApplicationTarget,
): ExceptionOccurrence | undefined {
  const { fingerprint, runtime } = row
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return undefined
  if (runtime !== 'browser' && runtime !== 'server') return undefined
  if (row.error_type === null || !ERROR_TYPE.test(row.error_type)) return undefined
  if (row.release === null || !RELEASE.test(row.release)) return undefined
  if (!Number.isSafeInteger(row.observed_at)) return undefined
  return {
    orgId: target.orgId,
    service: target.service,
    environment: target.environment,
    observedAt: new Date(row.observed_at).toISOString(),
    fingerprint,
    errorType: row.error_type,
    runtime: runtime as Runtime,
    release: row.release,
  }
}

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
  return { byRelease, conflict, coverage, sum }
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
  const { conflict, coverage, sum } = windowPoints(telemetry.points, end)
  const invocations = sum('invocations')
  const http5xx = sum('http5xx')
  const failures = sum('failures')
  let series: SeriesMeasurement
  if (conflict || coverage === undefined || coverage <= 0 || invocations === undefined)
    series = { coverage: 'missing' }
  else if (coverage >= 1 && http5xx !== undefined && failures !== undefined && !pointsCut)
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
