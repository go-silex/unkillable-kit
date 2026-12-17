import { ConfigError } from './config'
import { type IncidentScope, instant, validScope } from './incident-groups'
import { record } from './types'

/**
 * Breach rule for one counter measured against invocations. The window breaches when the count
 * reaches `count`, or, on complete data with at least `minInvocations`, when
 * `count / invocations` reaches `rateBps` basis points (500 = 5%).
 */
export type RateRule = { count: number | null; rateBps: number | null; minInvocations: number }

export type IncidentPolicy = {
  http5xx: RateRule
  failures: RateRule
  /** Occurrences of one fingerprint in one window that make a recurrence. */
  exceptions: { minOccurrences: number }
  /** Contiguous healthy coverage after the last breach that confirms recovery. */
  recoveryMs: number
  /** Windows starting more than this long before `now` are stale and ignored. */
  maxLatenessMs: number
  maxWindowMs: number
  /** Open incidents, in total and per scope. */
  maxIncidents: number
  maxIncidentsPerScope: number
  /** Incidents kept in the book (open, or resolved while a window can be replayed). */
  maxRetainedIncidents: number
  maxRetainedPerScope: number
  maxReleases: number
}

export type Coverage = 'complete' | 'partial' | 'missing'

/** Exact counters of one scope for one window. `partial` counts are lower bounds. */
export type SeriesMeasurement =
  | { coverage: 'complete' | 'partial'; invocations: number; http5xx: number; failures: number }
  | { coverage: 'missing' }

export type ScopeMeasurement = IncidentScope & {
  series: SeriesMeasurement
  /** Whether every `kit.exception` record of the scope for the window was received. */
  exceptions: Coverage
}

/**
 * - `breach`: the rule is met (a count on partial data is a lower bound and still breaches).
 * - `healthy`: complete data with enough traffic, below the rule.
 * - `no-traffic`: complete data without invocations.
 * - `low-traffic`: complete data with fewer invocations than the rate rule needs.
 * - `partial` / `missing`: incomplete or absent data, never evidence of health.
 */
export type EvidenceStatus =
  | 'breach'
  | 'healthy'
  | 'no-traffic'
  | 'low-traffic'
  | 'partial'
  | 'missing'

export type SignalEvidence = {
  status: EvidenceStatus
  /** Failing responses, failures or occurrences in the window; `null` when missing. */
  count: number | null
  invocations: number | null
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DEFAULT_RULE: Readonly<RateRule> = Object.freeze({
  count: 5,
  rateBps: 500,
  minInvocations: 20,
})

export const DEFAULT_INCIDENT_POLICY: Readonly<IncidentPolicy> = Object.freeze({
  http5xx: DEFAULT_RULE,
  failures: DEFAULT_RULE,
  exceptions: Object.freeze({ minOccurrences: 2 }),
  recoveryMs: 30 * MINUTE,
  maxLatenessMs: 24 * HOUR,
  maxWindowMs: 6 * HOUR,
  maxIncidents: 500,
  maxIncidentsPerScope: 50,
  maxRetainedIncidents: 2000,
  maxRetainedPerScope: 200,
  maxReleases: 5,
})

const POLICY_KEYS = Object.keys(DEFAULT_INCIDENT_POLICY)
const LIMITS = {
  recoveryMs: [MINUTE, 7 * 24 * HOUR],
  maxLatenessMs: [MINUTE, 7 * 24 * HOUR],
  maxWindowMs: [MINUTE, 24 * HOUR],
  maxIncidents: [1, 10_000],
  maxIncidentsPerScope: [1, 1_000],
  maxRetainedIncidents: [1, 100_000],
  maxRetainedPerScope: [1, 10_000],
  maxReleases: [2, 20],
} as const

function integer(value: unknown, fallback: number, min: number, max: number, key: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new ConfigError(`incidents.${key} must be an integer from ${min} to ${max}`)
  return value
}

function fields(value: unknown, keys: readonly string[], key: string): Record<string, unknown> {
  const object = record(value)
  if (!object || Object.keys(object).some((name) => !keys.includes(name)))
    throw new ConfigError(`incidents.${key} must be an object with only ${keys.join(', ')}`)
  return object
}

function readRule(value: unknown, key: string): RateRule {
  // Each signal gets its own copy, so changing one rule never changes the other.
  if (value === undefined) return { ...DEFAULT_RULE }
  const rule = fields(value, ['count', 'rateBps', 'minInvocations'], key)
  const count = rule.count === null ? null : integer(rule.count, 0, 1, 1e9, `${key}.count`) || null
  const rateBps =
    rule.rateBps === null ? null : integer(rule.rateBps, 0, 1, 10_000, `${key}.rateBps`) || null
  if (count === null && rateBps === null)
    throw new ConfigError(`incidents.${key} needs a count or a rateBps`)
  const minInvocations = integer(
    rule.minInvocations,
    DEFAULT_RULE.minInvocations,
    1,
    1e9,
    `${key}.minInvocations`,
  )
  return { count, rateBps, minInvocations }
}

/**
 * Validates an incident policy; omitted fields take `DEFAULT_INCIDENT_POLICY`. A rule object
 * replaces the default rule: omit a field or set it to `null` to disable that half of the rule.
 */
export function readIncidentPolicy(value: unknown = {}): IncidentPolicy {
  const input = fields(value, POLICY_KEYS, 'policy')
  const exceptions =
    input.exceptions === undefined
      ? { ...DEFAULT_INCIDENT_POLICY.exceptions }
      : {
          minOccurrences: integer(
            fields(input.exceptions, ['minOccurrences'], 'exceptions').minOccurrences,
            DEFAULT_INCIDENT_POLICY.exceptions.minOccurrences,
            1,
            1e9,
            'exceptions.minOccurrences',
          ),
        }
  const limit = (key: keyof typeof LIMITS) =>
    integer(input[key], DEFAULT_INCIDENT_POLICY[key], LIMITS[key][0], LIMITS[key][1], key)
  const policy: IncidentPolicy = {
    http5xx: readRule(input.http5xx, 'http5xx'),
    failures: readRule(input.failures, 'failures'),
    exceptions,
    recoveryMs: limit('recoveryMs'),
    maxLatenessMs: limit('maxLatenessMs'),
    maxWindowMs: limit('maxWindowMs'),
    maxIncidents: limit('maxIncidents'),
    maxIncidentsPerScope: limit('maxIncidentsPerScope'),
    maxRetainedIncidents: limit('maxRetainedIncidents'),
    maxRetainedPerScope: limit('maxRetainedPerScope'),
    maxReleases: limit('maxReleases'),
  }
  // Recovery evidence must still be replayable: a full recovery period plus the window it starts in.
  if (policy.maxLatenessMs < policy.recoveryMs + policy.maxWindowMs)
    throw new ConfigError(
      'incidents.maxLatenessMs must be at least incidents.recoveryMs + incidents.maxWindowMs',
    )
  if (policy.maxIncidentsPerScope > policy.maxIncidents)
    throw new ConfigError('incidents.maxIncidentsPerScope must not exceed incidents.maxIncidents')
  if (policy.maxRetainedPerScope > policy.maxRetainedIncidents)
    throw new ConfigError(
      'incidents.maxRetainedPerScope must not exceed incidents.maxRetainedIncidents',
    )
  // Every open incident is retained.
  if (policy.maxRetainedIncidents < policy.maxIncidents)
    throw new ConfigError('incidents.maxRetainedIncidents must be at least incidents.maxIncidents')
  if (policy.maxRetainedPerScope < policy.maxIncidentsPerScope)
    throw new ConfigError(
      'incidents.maxRetainedPerScope must be at least incidents.maxIncidentsPerScope',
    )
  return policy
}

/** Returns valid counters, or `undefined` for malformed or inconsistent ones. */
function validSeries(value: unknown): SeriesMeasurement | undefined {
  const series = record(value)
  if (series?.coverage === 'missing') return { coverage: 'missing' }
  if (series?.coverage !== 'complete' && series?.coverage !== 'partial') return undefined
  const { invocations, http5xx, failures } = series
  const counts = [invocations, http5xx, failures]
  if (
    counts.some((count) => typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
  )
    return undefined
  // Both counters are subsets of invocations; they may overlap.
  if (
    (http5xx as number) > (invocations as number) ||
    (failures as number) > (invocations as number)
  )
    return undefined
  return {
    coverage: series.coverage,
    invocations: invocations as number,
    http5xx: http5xx as number,
    failures: failures as number,
  }
}

export function validMeasurement(value: unknown): ScopeMeasurement | undefined {
  const scope = validScope(value)
  const series = validSeries(record(value)?.series)
  const exceptions = record(value)?.exceptions
  if (!(scope && series)) return undefined
  if (exceptions !== 'complete' && exceptions !== 'partial' && exceptions !== 'missing')
    return undefined
  return { ...scope, series, exceptions }
}

/** Evaluates HTTP 5xx or execution failures of one scope and window against their rule. */
export function evaluateSeries(
  series: SeriesMeasurement | undefined,
  signal: 'http5xx' | 'failures',
  rule: RateRule,
): SignalEvidence {
  if (!series || series.coverage === 'missing')
    return { status: 'missing', count: null, invocations: null }
  const count = series[signal]
  const { invocations } = series
  // A rate is only defined on complete data with enough invocations; BigInt keeps edges exact.
  const rateBps = rule.rateBps ?? 0
  const rated = series.coverage === 'complete' && rateBps > 0 && invocations >= rule.minInvocations
  let status: EvidenceStatus = 'healthy'
  if (
    (rule.count !== null && count >= rule.count) ||
    (rated && BigInt(count) * 10_000n >= BigInt(rateBps) * BigInt(invocations))
  )
    status = 'breach'
  else if (series.coverage === 'partial') status = 'partial'
  else if (invocations === 0) status = 'no-traffic'
  else if (rateBps > 0 && !rated) status = 'low-traffic'
  return { status, count, invocations }
}

/**
 * Evaluates one fingerprint's recurrence. Observed occurrences are never scaled up: on partial
 * coverage they can only prove a breach. Health needs complete exception coverage and measured
 * invocations in the same scope.
 */
export function evaluateRecurrence(
  occurrences: number,
  measurement: ScopeMeasurement | undefined,
  policy: Pick<IncidentPolicy, 'exceptions'>,
): SignalEvidence {
  const series = measurement?.series
  const invocations = series && series.coverage !== 'missing' ? series.invocations : null
  if (occurrences >= policy.exceptions.minOccurrences)
    return { status: 'breach', count: occurrences, invocations }
  const coverage = measurement?.exceptions ?? (occurrences ? 'partial' : 'missing')
  if (coverage === 'missing' || !series || series.coverage === 'missing')
    return { status: 'missing', count: occurrences || null, invocations }
  if (coverage === 'partial' || series.coverage === 'partial')
    return { status: 'partial', count: occurrences, invocations }
  return {
    status: series.invocations === 0 ? 'no-traffic' : 'healthy',
    count: occurrences,
    invocations,
  }
}

export function windowBounds(
  window: { start: string; end: string },
  now: string,
  policy: IncidentPolicy,
): { start: number; end: number } {
  const start = instant(window?.start)
  const end = instant(window?.end)
  const current = instant(now)
  if (start === undefined || end === undefined || current === undefined)
    throw new RangeError('Window bounds and now must be canonical UTC timestamps')
  if (start >= end || end - start > policy.maxWindowMs)
    throw new RangeError('Window must be non-empty and at most maxWindowMs long')
  if (end > current) throw new RangeError('Window must end at or before now')
  return { start, end }
}
