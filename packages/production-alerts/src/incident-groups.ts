/**
 * Groups `kit.exception` occurrences by Organization, service, environment and `kit.fingerprint`.
 * Every kept value is a validated technical token, a count or a UTC timestamp: no free text.
 */

export type Runtime = 'browser' | 'server'

/** One Organization's service in one deployment environment. */
export type IncidentScope = { orgId: string; service: string; environment: string }

/** One received `kit.exception` log record, already reduced to its technical attributes. */
export type ExceptionOccurrence = IncidentScope & {
  /** Canonical UTC timestamp (`Date#toISOString`). */
  observedAt: string
  /** `kit.fingerprint`: 32 lowercase hexadecimal characters. */
  fingerprint: string
  /** `error.type`, an identifier such as `TypeError`. */
  errorType: string
  /** `kit.runtime`. */
  runtime: Runtime
  /** `service.version` of the release that emitted the occurrence. */
  release: string
}

export type ExceptionRelease = {
  release: string
  count: number
  firstObservedAt: string
  lastObservedAt: string
}

export type ExceptionEvidence = {
  count: number
  firstObservedAt: string
  lastObservedAt: string
  /** Sorted, at most `MAX_ERROR_TYPES`. */
  errorTypes: string[]
  runtimes: Runtime[]
  /** Ordered by first observation; the earliest releases and the newest one are kept. */
  releases: ExceptionRelease[]
  /** True when other error types or releases were seen but not kept. */
  truncated: boolean
}

export type ExceptionGroup = ExceptionEvidence & { scope: IncidentScope; fingerprint: string }

export type ScopeOverflow = {
  scope: IncidentScope
  droppedGroups: number
  droppedOccurrences: number
}

export type ExceptionGrouping = {
  /** Ordered by scope, then count (descending), then fingerprint. */
  groups: ExceptionGroup[]
  /** Groups beyond the per-scope limit, ordered by scope. */
  overflow: ScopeOverflow[]
  /** Occurrences with an invalid attribute or outside the window. */
  rejected: number
}

/** Half-open range `[start, end)` in epoch milliseconds. */
export type Interval = { start: number; end: number }

/** Half-open range `[start, end)` as UTC timestamps. */
export type TimeRange = { start: string; end: string }

const MAX_ERROR_TYPES = 4

const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const FINGERPRINT = /^[0-9a-f]{32}$/
const ERROR_TYPE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

/** Parses a canonical UTC timestamp, or returns `undefined`. */
export function instant(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : undefined
}

export function iso(time: number): string {
  return new Date(time).toISOString()
}

export function validScope(value: unknown): IncidentScope | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { orgId, service, environment } = value as Record<string, unknown>
  return typeof orgId === 'string' &&
    ORG_ID.test(orgId) &&
    typeof service === 'string' &&
    NAME.test(service) &&
    typeof environment === 'string' &&
    NAME.test(environment)
    ? { orgId, service, environment }
    : undefined
}

/** `|` never occurs in a valid token, so the key is unambiguous. */
export function scopeKey(scope: IncidentScope): string {
  return `${scope.orgId}|${scope.service}|${scope.environment}`
}

export type ValidOccurrence = {
  time: number
  fingerprint: string
  errorType: string
  runtime: Runtime
  release: string
}

export type CollectedGroup = { scope: IncidentScope; fingerprint: string; items: ValidOccurrence[] }

/** Validates occurrences inside the half-open window and partitions them by scope and fingerprint. */
export function collectOccurrences(
  occurrences: readonly ExceptionOccurrence[],
  window: Interval,
): { groups: Map<string, CollectedGroup>; rejected: number } {
  const groups = new Map<string, CollectedGroup>()
  let rejected = 0
  for (const occurrence of occurrences) {
    const scope = validScope(occurrence)
    const time = instant(occurrence?.observedAt)
    const { fingerprint, errorType, runtime, release } = occurrence ?? {}
    if (
      !scope ||
      time === undefined ||
      time < window.start ||
      time >= window.end ||
      typeof fingerprint !== 'string' ||
      !FINGERPRINT.test(fingerprint) ||
      typeof errorType !== 'string' ||
      !ERROR_TYPE.test(errorType) ||
      (runtime !== 'browser' && runtime !== 'server') ||
      typeof release !== 'string' ||
      !RELEASE.test(release)
    ) {
      rejected++
      continue
    }
    const key = `${scopeKey(scope)}|exception:${fingerprint}`
    let group = groups.get(key)
    if (!group) {
      group = { scope, fingerprint, items: [] }
      groups.set(key, group)
    }
    group.items.push({ time, fingerprint, errorType, runtime, release })
  }
  return { groups, rejected }
}

/** Summarizes occurrences; `undefined` when there are none. */
export function summarize(
  items: readonly ValidOccurrence[],
  maxReleases: number,
): ExceptionEvidence | undefined {
  if (!items.length) return undefined
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  const errorTypes = new Set<string>()
  const runtimes = new Set<Runtime>()
  const releases = new Map<string, ExceptionRelease>()
  for (const item of items) {
    first = Math.min(first, item.time)
    last = Math.max(last, item.time)
    errorTypes.add(item.errorType)
    runtimes.add(item.runtime)
    const at = iso(item.time)
    addRelease(releases, {
      release: item.release,
      count: 1,
      firstObservedAt: at,
      lastObservedAt: at,
    })
  }
  return bound(
    {
      count: items.length,
      firstObservedAt: iso(first),
      lastObservedAt: iso(last),
      errorTypes: [...errorTypes],
      runtimes: [...runtimes],
      releases: [...releases.values()],
      truncated: false,
    },
    maxReleases,
  )
}

/** Adds evidence counted from disjoint time ranges. */
export function mergeEvidence(
  previous: ExceptionEvidence | undefined,
  next: ExceptionEvidence | undefined,
  maxReleases: number,
): ExceptionEvidence | undefined {
  if (!(previous && next)) return previous ?? next
  const releases = new Map<string, ExceptionRelease>()
  for (const release of [...previous.releases, ...next.releases]) addRelease(releases, release)
  return bound(
    {
      count: previous.count + next.count,
      // Canonical UTC timestamps sort chronologically as strings.
      firstObservedAt: [previous.firstObservedAt, next.firstObservedAt].sort()[0],
      lastObservedAt: [previous.lastObservedAt, next.lastObservedAt].sort()[1],
      errorTypes: [...new Set([...previous.errorTypes, ...next.errorTypes])],
      runtimes: [...new Set([...previous.runtimes, ...next.runtimes])],
      releases: [...releases.values()],
      truncated: previous.truncated || next.truncated,
    },
    maxReleases,
  )
}

function addRelease(releases: Map<string, ExceptionRelease>, add: ExceptionRelease): void {
  const kept = releases.get(add.release)
  if (!kept) {
    releases.set(add.release, { ...add })
    return
  }
  kept.count += add.count
  if (add.firstObservedAt < kept.firstObservedAt) kept.firstObservedAt = add.firstObservedAt
  if (add.lastObservedAt > kept.lastObservedAt) kept.lastObservedAt = add.lastObservedAt
}

function bound(evidence: ExceptionEvidence, maxReleases: number): ExceptionEvidence {
  const errorTypes = evidence.errorTypes.sort()
  const runtimes = evidence.runtimes.sort()
  const releases = evidence.releases.sort(
    (a, b) => compare(a.firstObservedAt, b.firstObservedAt) || compare(a.release, b.release),
  )
  let truncated = evidence.truncated || errorTypes.length > MAX_ERROR_TYPES
  let keptReleases = releases
  if (releases.length > maxReleases) {
    truncated = true
    // Keep the releases where the fingerprint first appeared and the newest one.
    keptReleases = [...releases.slice(0, maxReleases - 1), releases[releases.length - 1]]
  }
  return {
    ...evidence,
    errorTypes: errorTypes.slice(0, MAX_ERROR_TYPES),
    runtimes,
    releases: keptReleases,
    truncated,
  }
}

/** Groups occurrences of one window, keeping the `maxGroupsPerScope` most frequent per scope. */
export function groupExceptions(
  occurrences: readonly ExceptionOccurrence[],
  window: TimeRange,
  limits: { maxGroupsPerScope: number; maxReleases: number },
): ExceptionGrouping {
  const start = instant(window.start)
  const end = instant(window.end)
  if (start === undefined || end === undefined || start >= end)
    throw new RangeError('Exception window must be canonical UTC timestamps with start < end')
  positive(limits.maxGroupsPerScope, 'maxGroupsPerScope')
  positive(limits.maxReleases, 'maxReleases')
  const { groups, rejected } = collectOccurrences(occurrences, { start, end })
  const byScope = new Map<string, CollectedGroup[]>()
  for (const group of groups.values()) {
    const key = scopeKey(group.scope)
    byScope.set(key, [...(byScope.get(key) ?? []), group])
  }
  const result: ExceptionGrouping = { groups: [], overflow: [], rejected }
  for (const key of [...byScope.keys()].sort()) {
    const ranked = (byScope.get(key) ?? []).sort(
      (a, b) => b.items.length - a.items.length || compare(a.fingerprint, b.fingerprint),
    )
    for (const group of ranked.slice(0, limits.maxGroupsPerScope)) {
      const evidence = summarize(group.items, limits.maxReleases)
      if (evidence)
        result.groups.push({ scope: group.scope, fingerprint: group.fingerprint, ...evidence })
    }
    const dropped = ranked.slice(limits.maxGroupsPerScope)
    if (dropped.length)
      result.overflow.push({
        scope: ranked[0].scope,
        droppedGroups: dropped.length,
        droppedOccurrences: dropped.reduce((sum, group) => sum + group.items.length, 0),
      })
  }
  return result
}

function positive(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer`)
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
