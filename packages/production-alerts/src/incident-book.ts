import { compare, type IncidentScope, iso, scopeKey } from './incident-groups'
import type { IncidentPolicy } from './incident-policy'
import { fromApplied, toApplied } from './incident-transitions'
import type { IncidentBook, Work } from './incident-types'

/**
 * The book's three lifetimes: open incidents take admission slots; resolved incidents stay while
 * one of their breach windows can be replayed; an evicted incident leaves a tombstone so a replay
 * of its windows never notifies again. Everything expires at the lateness horizon.
 */
export type Memory = {
  horizon: number
  incidents: Map<string, Work>
  tombstones: Map<string, { scope: IncidentScope; floor: number }>
  scopeFloors: Map<string, { scope: IncidentScope; floor: number }>
}

function raise(
  floors: Map<string, { scope: IncidentScope; floor: number }>,
  key: string,
  scope: IncidentScope,
  floor: number,
): void {
  floors.set(key, { scope, floor: Math.max(floor, floors.get(key)?.floor ?? floor) })
}

/** Drops windows that can no longer be replayed; true while the incident must be kept. */
function prune(incident: Work, horizon: number): boolean {
  incident.floor = Math.max(incident.floor, horizon)
  incident.windows = incident.windows.filter((window) => window.end > incident.floor)
  return incident.status === 'open' || incident.windows.some((w) => w.status === 'breach')
}

/** Forgets an incident; a floor beyond the horizon stays as its tombstone. */
function forget(memory: Memory, incident: Work, floor: number): void {
  memory.incidents.delete(incident.key)
  if (floor > memory.horizon) raise(memory.tombstones, incident.key, incident.scope, floor)
}

export function loadBook(previous: IncidentBook, horizon: number): Memory {
  const memory: Memory = {
    horizon,
    incidents: new Map(),
    tombstones: new Map(),
    scopeFloors: new Map(),
  }
  for (const { key, scope, floor } of previous.tombstones)
    if (Date.parse(floor) > horizon) raise(memory.tombstones, key, scope, Date.parse(floor))
  for (const { scope, floor } of previous.scopeFloors)
    if (Date.parse(floor) > horizon)
      raise(memory.scopeFloors, scopeKey(scope), scope, Date.parse(floor))
  for (const incident of previous.incidents) {
    const work: Work = {
      ...incident,
      windows: toApplied(incident.windows),
      floor: Date.parse(incident.floor ?? '') || horizon,
    }
    memory.incidents.set(work.key, work)
    // Healthy windows alone cannot open anything on replay, so they never keep an incident.
    if (!prune(work, horizon)) forget(memory, work, work.floor)
  }
  return memory
}

/** Windows of `key` starting before this instant never open an incident. */
export function replayFloor(memory: Memory, key: string, scope: IncidentScope): number {
  const tombstone = memory.tombstones.get(key)?.floor ?? memory.horizon
  const scoped = memory.scopeFloors.get(scopeKey(scope))?.floor ?? memory.horizon
  return Math.max(memory.horizon, tombstone, scoped)
}

/**
 * Keeps at most `maxIncidents` resolved incidents and as many tombstones. The oldest recovery is
 * evicted first and leaves a tombstone past its last window; the lowest tombstone folds into its
 * scope's floor, which never affects another scope.
 */
export function retire(memory: Memory, policy: IncidentPolicy): void {
  const resolved = [...memory.incidents.values()]
    .filter((incident) => incident.status === 'resolved')
    .sort(
      (a, b) =>
        Date.parse(a.resolvedAt ?? '') - Date.parse(b.resolvedAt ?? '') || compare(a.key, b.key),
    )
  for (const incident of resolved.slice(0, Math.max(0, resolved.length - policy.maxIncidents)))
    forget(memory, incident, Math.max(incident.floor, ...incident.windows.map((w) => w.end)))
  const tombstones = [...memory.tombstones.entries()].sort(
    ([a, x], [b, y]) => x.floor - y.floor || compare(a, b),
  )
  for (const [key, { scope, floor }] of tombstones.slice(
    0,
    Math.max(0, tombstones.length - policy.maxIncidents),
  )) {
    memory.tombstones.delete(key)
    raise(memory.scopeFloors, scopeKey(scope), scope, floor)
  }
}

/** Serializes the book; a floor at or before the horizon adds nothing, so it is omitted. */
export function toBook(memory: Memory): IncidentBook {
  const { horizon } = memory
  return {
    version: 1,
    incidents: [...memory.incidents.values()]
      .sort((a, b) => compare(a.key, b.key))
      .map((incident) => ({
        ...incident,
        windows: fromApplied(incident.windows),
        floor: incident.floor > horizon ? iso(incident.floor) : null,
      })),
    tombstones: [...memory.tombstones.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([key, { scope, floor }]) => ({ key, scope, floor: iso(floor) })),
    scopeFloors: [...memory.scopeFloors.entries()]
      .sort(([a], [b]) => compare(a, b))
      .map(([, { scope, floor }]) => ({ scope, floor: iso(floor) })),
  }
}
