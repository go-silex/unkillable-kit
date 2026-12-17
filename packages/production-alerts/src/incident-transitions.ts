import { type Interval, iso, mergeEvidence, summarize } from './incident-groups'
import type { IncidentPolicy, ScopeMeasurement, SignalEvidence } from './incident-policy'
import type {
  Applied,
  AppliedWindow,
  Candidate,
  IncidentTransition,
  TransitionKind,
  Work,
} from './incident-types'

/**
 * Applies one signal's evidence for one window to one incident. Each incident keeps the windows
 * applied to it that can still be replayed, so duplicates are recognised exactly. A window is
 * admitted only if it starts at or after the incident's threshold, and windows ending at or
 * before that threshold are dropped: every admitted window sees all evidence that overlaps it.
 */

/** Enough for one window every 5 minutes over the default 24-hour lateness. */
const MAX_WINDOWS = 288

export function toApplied(windows: readonly AppliedWindow[]): Applied[] {
  return windows.map(({ start, end, status, counted }) => ({
    start: Date.parse(start),
    end: Date.parse(end),
    status,
    counted,
  }))
}

export function fromApplied(windows: readonly Applied[]): AppliedWindow[] {
  return windows.map(({ start, end, status, counted }) => ({
    start: iso(start),
    end: iso(end),
    status,
    counted,
  }))
}

/** Drops windows that can no longer be replayed; false when nothing about the incident remains. */
export function prune(incident: Work, horizon: number): boolean {
  incident.floor = Math.max(incident.floor, horizon)
  incident.windows = incident.windows.filter((window) => window.end > incident.floor)
  return incident.status === 'open' || incident.windows.length > 0
}

/** Sorted union of the windows that match; touching windows merge. */
function union(windows: readonly Applied[], keep: (window: Applied) => boolean): Interval[] {
  const merged: Interval[] = []
  for (const { start, end } of windows.filter(keep).sort((a, b) => a.start - b.start)) {
    const last = merged[merged.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else merged.push({ start, end })
  }
  return merged
}

/** Parts of `window` that `ranges` do not cover and that start at or after `from`. */
function uncovered(window: Interval, ranges: readonly Interval[], from: number): Interval[] {
  const parts: Interval[] = []
  let cursor = Math.max(window.start, from)
  for (const range of ranges) {
    if (range.end <= cursor) continue
    if (range.start >= window.end) break
    if (range.start > cursor) parts.push({ start: cursor, end: range.start })
    cursor = Math.max(cursor, range.end)
  }
  if (cursor < window.end) parts.push({ start: cursor, end: window.end })
  return parts
}

/** Keeps the newest windows; the floor rises past the dropped ones so none is applied again. */
function remember(incident: Work, window: Applied): void {
  incident.windows.push(window)
  incident.windows.sort((a, b) => a.end - b.end || a.start - b.start)
  const dropped = incident.windows.splice(0, Math.max(0, incident.windows.length - MAX_WINDOWS))
  for (const old of dropped) incident.floor = Math.max(incident.floor, old.end)
  incident.windows = incident.windows.filter((kept) => kept.end > incident.floor)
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
  policy: IncidentPolicy,
): boolean {
  if (incident.signal !== 'exception') return false
  const items = candidate.group?.items ?? []
  if (!items.length && (measurement?.exceptions ?? 'missing') === 'missing') return false
  const fresh = uncovered(
    window,
    union(incident.windows, (applied) => applied.counted),
    window.start,
  )
  const added = summarize(
    items.filter((item) => fresh.some((part) => item.time >= part.start && item.time < part.end)),
    policy.maxReleases,
  )
  incident.exceptions =
    mergeEvidence(incident.exceptions ?? undefined, added, policy.maxReleases) ?? null
  return true
}

function recordBreach(incident: Work, window: Interval, evidence: SignalEvidence): void {
  incident.breachWindows++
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
 * The first stretch, starting at or after `from`, covered by healthy windows that start at or
 * after `from`, minus time measured without traffic or in breach, that lasts `recoveryMs`.
 * Evidence before the floor is gone, so only time after it counts.
 */
function confirmedRecovery(incident: Work, from: number, policy: IncidentPolicy) {
  const cuts = union(incident.windows, (w) => w.status === 'no-traffic' || w.status === 'breach')
  const healthy = union(incident.windows, (w) => w.status === 'healthy' && w.start >= from)
  for (const range of healthy)
    for (const part of uncovered(range, cuts, incident.floor))
      if (part.end - part.start >= policy.recoveryMs) return part
}

function applyBreach(
  incident: Work,
  window: Interval,
  evidence: SignalEvidence,
  covered: boolean,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  // A window inside already applied breach windows carries no new failure.
  if (covered) return undefined
  recordBreach(incident, window, evidence)
  const reopen = incident.status === 'resolved'
  // A late window already followed by confirmed recovery is history, not a recurrence.
  if (reopen && confirmedRecovery(incident, window.end, policy)) return undefined
  incident.lastBreachAt = iso(Math.max(Date.parse(incident.lastBreachAt), window.end))
  if (!reopen) return transition(incident, 'continued', window, evidence)
  incident.status = 'open'
  incident.episode++
  incident.openedAt = iso(window.start)
  incident.recoveryStartedAt = null
  incident.resolvedAt = null
  return transition(incident, 'reopened', window, evidence)
}

function applyHealth(
  incident: Work,
  window: Interval,
  evidence: SignalEvidence,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  if (incident.status !== 'open' || evidence.status !== 'healthy') return undefined
  const confirmed = confirmedRecovery(incident, Date.parse(incident.lastBreachAt), policy)
  if (!confirmed) return undefined
  incident.status = 'resolved'
  incident.recoveryStartedAt = iso(confirmed.start)
  incident.resolvedAt = iso(confirmed.end)
  return transition(incident, 'recovered', window, evidence)
}

/** Applies the window once; a window already applied, or before the floor, changes nothing. */
export function apply(
  incident: Work,
  candidate: Candidate,
  measurement: ScopeMeasurement | undefined,
  window: Interval,
  policy: IncidentPolicy,
): IncidentTransition | undefined {
  const { evidence } = candidate
  if (evidence.status === 'missing' && !candidate.group) return undefined
  if (window.start < incident.floor) return undefined
  if (incident.windows.some((w) => w.start === window.start && w.end === window.end))
    return undefined
  const within = (status: (applied: Applied) => boolean) =>
    !uncovered(window, union(incident.windows, status), window.start).length
  const covered = within((applied) => applied.status === 'breach')
  // A breach window inside applied ones, with nothing left to count, adds no evidence.
  if (
    covered &&
    evidence.status === 'breach' &&
    (incident.signal !== 'exception' || within((applied) => applied.counted))
  )
    return undefined
  const counted = count(incident, candidate, measurement, window, policy)
  remember(incident, { ...window, status: evidence.status, counted })
  if (window.end > Date.parse(incident.lastEvidenceAt)) incident.lastEvidenceAt = iso(window.end)
  return evidence.status === 'breach'
    ? applyBreach(incident, window, evidence, covered, policy)
    : applyHealth(incident, window, evidence, policy)
}

/** A new incident counts every occurrence of its opening window: nothing was applied before. */
export function open(
  candidate: Candidate,
  window: Interval,
  horizon: number,
  policy: IncidentPolicy,
): Work {
  const id = `${candidate.key}@${iso(window.start)}`
  const at = iso(window.start)
  const items = candidate.group?.items ?? []
  const exception = candidate.signal === 'exception'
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
    exceptions: exception ? (summarize(items, policy.maxReleases) ?? null) : null,
    windows: [{ ...window, status: 'breach', counted: exception }],
    floor: horizon,
  }
}
