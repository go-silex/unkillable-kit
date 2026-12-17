import { type Interval, iso, mergeEvidence, summarize } from './incident-groups'
import type { IncidentPolicy, ScopeMeasurement, SignalEvidence } from './incident-policy'
import type {
  Candidate,
  IncidentTransition,
  TimeRange,
  TransitionKind,
  Work,
} from './incident-types'

/** Applies one signal's evidence for one window to one incident; ranges keep it idempotent. */

/** Enough for one disjoint window every 15 minutes over the default 24-hour lateness. */
const MAX_RANGES = 128

export function toRanges(ranges: readonly TimeRange[]): Interval[] {
  return ranges.map((range) => ({ start: Date.parse(range.start), end: Date.parse(range.end) }))
}

export function fromRanges(ranges: readonly Interval[]): TimeRange[] {
  return ranges.map((range) => ({ start: iso(range.start), end: iso(range.end) }))
}

/** Sorted union; touching ranges merge. */
function union(ranges: readonly Interval[], add: Interval): Interval[] {
  const merged: Interval[] = []
  for (const range of [...ranges, add].sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1]
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
    else merged.push({ ...range })
  }
  return merged
}

/** Parts of `window` that `ranges` do not cover and that start at or after `horizon`. */
function uncovered(window: Interval, ranges: readonly Interval[], horizon: number): Interval[] {
  const parts: Interval[] = []
  let cursor = Math.max(window.start, horizon)
  for (const range of ranges) {
    if (range.end <= cursor) continue
    if (range.start >= window.end) break
    if (range.start > cursor) parts.push({ start: cursor, end: range.start })
    cursor = Math.max(cursor, range.end)
  }
  if (cursor < window.end) parts.push({ start: cursor, end: window.end })
  return parts
}

/**
 * Fills the smallest gaps: a filled gap reads as already applied, so a late window inside it
 * is skipped (counted too little) rather than counted twice.
 */
function fillSmallestGaps(ranges: Interval[]): Interval[] {
  const merged = ranges.map((range) => ({ ...range }))
  while (merged.length > MAX_RANGES) {
    let at = 1
    for (let index = 2; index < merged.length; index++)
      if (merged[index].start - merged[index - 1].end < merged[at].start - merged[at - 1].end)
        at = index
    merged[at - 1].end = merged[at].end
    merged.splice(at, 1)
  }
  return merged
}

export function transition(
  incident: Work,
  kind: TransitionKind,
  window: Interval,
  evidence: SignalEvidence,
): IncidentTransition {
  const suffix =
    kind === 'continued' ? `/continued/${iso(window.start)}/${iso(window.end)}` : `/${kind}`
  return {
    id: `${incident.id}/${incident.episode}${suffix}`,
    kind,
    notify: kind !== 'continued',
    incidentId: incident.id,
    key: incident.key,
    scope: incident.scope,
    signal: incident.signal,
    fingerprint: incident.fingerprint,
    episode: incident.episode,
    window: { start: iso(window.start), end: iso(window.end) },
    evidence,
  }
}

/** Counts occurrences of the window that no earlier window of this incident counted. */
function count(
  incident: Work,
  candidate: Candidate,
  measurement: ScopeMeasurement | undefined,
  window: Interval,
  horizon: number,
  policy: IncidentPolicy,
): void {
  if (incident.signal !== 'exception') return
  const items = candidate.group?.items ?? []
  if (!items.length && (measurement?.exceptions ?? 'missing') === 'missing') return
  const fresh = uncovered(window, incident.counted, horizon)
  const added = summarize(
    items.filter((item) => fresh.some((part) => item.time >= part.start && item.time < part.end)),
    policy.maxReleases,
  )
  incident.exceptions =
    mergeEvidence(incident.exceptions ?? undefined, added, policy.maxReleases) ?? null
  incident.counted = fillSmallestGaps(union(incident.counted, window))
}

function recordBreach(incident: Work, window: Interval, evidence: SignalEvidence): void {
  incident.breachWindows++
  incident.breaches = fillSmallestGaps(union(incident.breaches, window))
  incident.firstBreachAt = iso(Math.min(Date.parse(incident.firstBreachAt), window.start))
  const peak = evidence.count ?? 0
  if (peak > incident.peak.count)
    incident.peak = {
      count: peak,
      invocations: evidence.invocations,
      window: { start: iso(window.start), end: iso(window.end) },
    }
}

/**
 * The first stretch of healthy windows, minus any time measured without traffic, that starts
 * at or after `from` and lasts `recoveryMs`.
 */
function confirmedRecovery(incident: Work, from: number, policy: IncidentPolicy) {
  for (const range of incident.healthy)
    for (const part of uncovered(range, incident.idle, Number.NEGATIVE_INFINITY))
      if (part.start >= from && part.end - part.start >= policy.recoveryMs) return part
}

/** Health measured before or across the newest breach no longer counts towards recovery. */
function moveLastBreach(incident: Work, end: number): void {
  const lastBreach = Math.max(Date.parse(incident.lastBreachAt), end)
  incident.lastBreachAt = iso(lastBreach)
  incident.healthy = incident.healthy.filter((range) => range.start >= lastBreach)
}

function applyBreach(
  incident: Work,
  window: Interval,
  evidence: SignalEvidence,
  horizon: number,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  // A duplicate or already covered breach window carries no new failure.
  if (!uncovered(window, incident.breaches, horizon).length) return undefined
  recordBreach(incident, window, evidence)
  if (incident.status === 'open') {
    moveLastBreach(incident, window.end)
    return transition(incident, 'continued', window, evidence)
  }
  // A late window already followed by confirmed recovery is history, not a recurrence.
  if (confirmedRecovery(incident, window.end, policy)) return undefined
  incident.status = 'open'
  incident.episode++
  incident.openedAt = iso(window.start)
  incident.recoveryStartedAt = null
  incident.resolvedAt = null
  moveLastBreach(incident, window.end)
  return transition(incident, 'reopened', window, evidence)
}

function applyHealth(
  incident: Work,
  window: Interval,
  evidence: SignalEvidence,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  const lastBreach = Date.parse(incident.lastBreachAt)
  // Time measured without traffic is cut from any health that overlaps it.
  if (evidence.status === 'no-traffic')
    incident.idle = fillSmallestGaps(union(incident.idle, window))
  // Only healthy windows wholly after the last breach count towards recovery. Dropping the
  // oldest health evidence can delay a recovery, never invent one.
  else if (evidence.status === 'healthy' && window.start >= lastBreach)
    incident.healthy = union(incident.healthy, window).slice(-MAX_RANGES)
  else return undefined
  const confirmed = incident.status === 'open' && confirmedRecovery(incident, lastBreach, policy)
  if (!confirmed) return undefined
  incident.status = 'resolved'
  incident.recoveryStartedAt = iso(confirmed.start)
  incident.resolvedAt = iso(confirmed.end)
  return transition(incident, 'recovered', window, evidence)
}

export function apply(
  incident: Work,
  candidate: Candidate,
  measurement: ScopeMeasurement | undefined,
  window: Interval,
  horizon: number,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  const { evidence } = candidate
  if (evidence.status === 'missing' && !candidate.group) return undefined
  count(incident, candidate, measurement, window, horizon, policy)
  if (window.end > Date.parse(incident.lastEvidenceAt)) incident.lastEvidenceAt = iso(window.end)
  return evidence.status === 'breach'
    ? applyBreach(incident, window, evidence, horizon, policy)
    : applyHealth(incident, window, evidence, policy)
}

/** A new incident counts every occurrence of its opening window: nothing was applied before. */
export function open(candidate: Candidate, window: Interval, policy: IncidentPolicy): Work {
  const id = `${candidate.key}@${iso(window.start)}`
  const at = iso(window.start)
  const items = candidate.group?.items ?? []
  return {
    id,
    key: candidate.key,
    scope: candidate.scope,
    signal: candidate.signal,
    fingerprint: candidate.fingerprint,
    status: 'open',
    episode: 1,
    openedAt: at,
    firstBreachAt: at,
    lastBreachAt: iso(window.end),
    lastEvidenceAt: iso(window.end),
    recoveryStartedAt: null,
    resolvedAt: null,
    breachWindows: 1,
    peak: {
      count: candidate.evidence.count ?? 0,
      invocations: candidate.evidence.invocations,
      window: { start: at, end: iso(window.end) },
    },
    exceptions:
      candidate.signal === 'exception' ? (summarize(items, policy.maxReleases) ?? null) : null,
    breaches: [{ ...window }],
    healthy: [],
    idle: [],
    counted: candidate.signal === 'exception' ? [{ ...window }] : [],
  }
}
