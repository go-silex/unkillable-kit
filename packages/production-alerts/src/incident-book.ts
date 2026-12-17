import { compare, type IncidentScope, iso, scopeKey } from './incident-groups'
import type { IncidentPolicy } from './incident-policy'
import { fromApplied, open, reopen, toApplied, transition } from './incident-transitions'
import type {
  Candidate,
  IncidentBook,
  IncidentCapacity,
  IncidentLimit,
  IncidentOverflow,
  IncidentTransition,
  Work,
} from './incident-types'

/**
 * The book keeps every incident while one of its windows can still be replayed, so a replay is
 * always recognised. It never evicts: when a limit is reached, the opening or reopening is
 * refused and reported instead, and the limits bound the book.
 */

/** Drops windows that can no longer be replayed; true while the incident must be kept. */
function prune(incident: Work, horizon: number): boolean {
  incident.floor = Math.max(incident.floor, horizon)
  incident.windows = incident.windows.filter((window) => window.end > incident.floor)
  // Healthy windows that counted nothing cannot open or count anything on replay.
  return (
    incident.status === 'open' ||
    incident.windows.some((window) => window.status === 'breach' || window.counted)
  )
}

export function loadBook(previous: IncidentBook, horizon: number): Map<string, Work> {
  const incidents = new Map<string, Work>()
  for (const incident of previous.incidents) {
    const work: Work = {
      ...incident,
      windows: toApplied(incident.windows),
      floor: Date.parse(incident.floor ?? '') || horizon,
    }
    if (prune(work, horizon)) incidents.set(work.key, work)
  }
  return incidents
}

/** Serializes the book; a floor at or before the horizon adds nothing, so it is omitted. */
export function toBook(incidents: Map<string, Work>, horizon: number): IncidentBook {
  return {
    version: 1,
    incidents: [...incidents.values()]
      .sort((a, b) => compare(a.key, b.key))
      .map((incident) => ({
        ...incident,
        windows: fromApplied(incident.windows),
        floor: incident.floor > horizon ? iso(incident.floor) : null,
      })),
  }
}

/** A breach of a key without an incident, or the recurrence of a resolved incident. */
export type Opening = { candidate: Candidate; incident?: Work }

type Count = { open: number; retained: number }
type Use = Count & { scope: IncidentScope }

function usage(incidents: Map<string, Work>): { total: Count; scopes: Map<string, Use> } {
  const total: Count = { open: 0, retained: 0 }
  const scopes = new Map<string, Use>()
  for (const { scope, status } of incidents.values()) {
    const key = scopeKey(scope)
    const use = scopes.get(key) ?? { scope, open: 0, retained: 0 }
    const open = status === 'open' ? 1 : 0
    use.open += open
    use.retained++
    total.open += open
    total.retained++
    scopes.set(key, use)
  }
  return { total, scopes }
}

/** Limits that refuse the opening; a reopening already holds its place in the book. */
function refusals(total: Count, use: Count, reopening: boolean, policy: IncidentPolicy) {
  const limits: IncidentLimit[] = []
  if (total.open >= policy.maxIncidents) limits.push('maxIncidents')
  if (use.open >= policy.maxIncidentsPerScope) limits.push('maxIncidentsPerScope')
  if (reopening) return limits
  if (total.retained >= policy.maxRetainedIncidents) limits.push('maxRetainedIncidents')
  if (use.retained >= policy.maxRetainedPerScope) limits.push('maxRetainedPerScope')
  return limits
}

/** Round-robin across scopes, highest count first. */
function rank(openings: readonly Opening[]): Opening[] {
  const queues = new Map<string, Opening[]>()
  for (const opening of openings) {
    const scope = scopeKey(opening.candidate.scope)
    queues.set(scope, [...(queues.get(scope) ?? []), opening])
  }
  const ranked: { opening: Opening; rank: number }[] = []
  for (const [, list] of [...queues.entries()].sort(([a], [b]) => compare(a, b))) {
    list.sort(
      (a, b) =>
        (b.candidate.evidence.count ?? 0) - (a.candidate.evidence.count ?? 0) ||
        compare(a.candidate.key, b.candidate.key),
    )
    for (const [index, opening] of list.entries()) ranked.push({ opening, rank: index })
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ opening }) => opening)
}

const LIMIT_ORDER: readonly IncidentLimit[] = [
  'maxIncidents',
  'maxIncidentsPerScope',
  'maxRetainedIncidents',
  'maxRetainedPerScope',
]

function refuse(
  overflow: Map<string, IncidentOverflow>,
  { candidate, incident }: Opening,
  limits: readonly IncidentLimit[],
): void {
  const scope = scopeKey(candidate.scope)
  const entry = overflow.get(scope) ?? {
    scope: candidate.scope,
    droppedIncidents: 0,
    droppedReopenings: 0,
    droppedOccurrences: 0,
    limits: [],
  }
  // A refused recurrence keeps its occurrences in the resolved incident's evidence.
  if (incident) entry.droppedReopenings++
  else {
    entry.droppedIncidents++
    entry.droppedOccurrences += candidate.group?.items.length ?? 0
  }
  entry.limits = LIMIT_ORDER.filter(
    (limit) => entry.limits.includes(limit) || limits.includes(limit),
  )
  overflow.set(scope, entry)
}

/**
 * The only way into the open set: every opening and reopening is checked against the open and
 * retained limits; a refused one is reported per scope with the limits that refused it.
 */
export function admit(
  openings: readonly Opening[],
  incidents: Map<string, Work>,
  window: { start: number; end: number },
  floor: number,
  policy: IncidentPolicy,
): { opened: IncidentTransition[]; overflow: IncidentOverflow[] } {
  const { total, scopes } = usage(incidents)
  const opened: IncidentTransition[] = []
  const overflow = new Map<string, IncidentOverflow>()
  for (const opening of rank(openings)) {
    const { candidate, incident } = opening
    const scope = scopeKey(candidate.scope)
    const use = scopes.get(scope) ?? { scope: candidate.scope, open: 0, retained: 0 }
    const limits = refusals(total, use, Boolean(incident), policy)
    if (limits.length) {
      refuse(overflow, opening, limits)
      continue
    }
    use.open++
    total.open++
    if (incident) opened.push(reopen(incident, window, candidate.evidence))
    else {
      const created = open(candidate, window, floor, policy)
      incidents.set(candidate.key, created)
      use.retained++
      total.retained++
      opened.push(transition(created, 'opened', window, candidate.evidence))
    }
    scopes.set(scope, use)
  }
  return {
    opened,
    overflow: [...overflow.entries()].sort(([a], [b]) => compare(a, b)).map(([, entry]) => entry),
  }
}

/** Usage after the step and its limits, so a caller can tell saturation from restored capacity. */
export function capacity(incidents: Map<string, Work>, policy: IncidentPolicy): IncidentCapacity {
  const { total, scopes } = usage(incidents)
  return {
    open: total.open,
    retained: total.retained,
    limits: {
      maxIncidents: policy.maxIncidents,
      maxIncidentsPerScope: policy.maxIncidentsPerScope,
      maxRetainedIncidents: policy.maxRetainedIncidents,
      maxRetainedPerScope: policy.maxRetainedPerScope,
    },
    scopes: [...scopes.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([, { scope, open, retained }]) => ({ scope, open, retained })),
  }
}
