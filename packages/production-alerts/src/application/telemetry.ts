import type { ExceptionOccurrence, Runtime } from '../incident-groups'
import { type ApplicationTarget, WINDOW_MS } from './config'

/** The part of a D1 binding this module uses. */
type AlertsD1Statement = {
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
export type MetricKey = keyof typeof METRICS
const METRIC_KEYS = Object.fromEntries(
  Object.entries(METRICS).map(([key, name]) => [name, key as MetricKey]),
) as Record<string, MetricKey>
const COUNTERS: readonly MetricKey[] = ['invocations', 'http5xx', 'failures']
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/
const FINGERPRINT = /^[0-9a-f]{32}$/
const ERROR_TYPE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/
/** Five metrics per window over the longest lookback (2 × 180 minutes), plus duplicates. */
const MAX_POINTS = 5 * 72 * 2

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

/**
 * One accepted metric point. `release` is the raw resource `service.version`, kept distinct per
 * label so releases never merge; `named` tells whether it is absent or a renderable token.
 */
type Point = { key: MetricKey; end: number; value: number; release: string | null; named: boolean }

/**
 * A stored metric point the evaluator rejected. `end` is the window it falls in (`null` when its
 * time is unusable, which affects every window); `release` is its token `service.version`, if
 * any; `signal` tells whether it is a positive counter value, so its release was seen serving.
 */
type RejectedPoint = { end: number | null; release: string | undefined; signal: boolean }

export type TargetTelemetry = {
  points: Point[]
  /** Set when the point read was truncated: windows ending at or after it are incomplete. */
  pointsUntil: number | null
  occurrences: ExceptionOccurrence[]
  /** Set when the record read was truncated: windows ending after it are incomplete. */
  occurrencesUntil: number | null
  rejectedPoints: RejectedPoint[]
  /**
   * Times of rejected `kit.exception` records; `null` when the time itself is unusable, which
   * leaves every window's exceptions incomplete.
   */
  rejectedAt: (number | null)[]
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
  const rejectedPoints: RejectedPoint[] = []
  for (const row of pointRows) {
    const point = acceptPoint(row)
    if (point) points.push(point)
    else rejectedPoints.push(rejectedPoint(row))
  }
  const { occurrences, rejectedAt } = acceptOccurrences(eventRows, target)
  return {
    points,
    pointsUntil: pointsTruncated ? (pointRows.at(-1)?.recorded_at ?? null) : null,
    occurrences,
    occurrencesUntil: eventsTruncated ? (eventRows.at(-1)?.observed_at ?? null) : null,
    rejectedPoints,
    rejectedAt,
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
  const { release } = row
  return { key, end, value, release, named: release === null || RELEASE.test(release) }
}

function rejectedPoint(row: PointRow): RejectedPoint {
  const { recorded_at: time, value, release } = row
  const counter = COUNTERS.includes(METRIC_KEYS[row.name] as MetricKey)
  return {
    end: Number.isSafeInteger(time) ? Math.ceil(time / WINDOW_MS) * WINDOW_MS : null,
    release: release !== null && RELEASE.test(release) ? release : undefined,
    signal: counter && typeof value === 'number' && value > 0,
  }
}

function acceptOccurrences(eventRows: EventRow[], target: ApplicationTarget) {
  const occurrences: ExceptionOccurrence[] = []
  const rejectedAt: (number | null)[] = []
  for (const row of eventRows) {
    const occurrence = acceptOccurrence(row, target)
    if (occurrence) occurrences.push(occurrence)
    else rejectedAt.push(Number.isSafeInteger(row.observed_at) ? row.observed_at : null)
  }
  return { occurrences, rejectedAt }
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
