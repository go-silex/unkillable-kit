/**
 * Reduces one grouped `kit.exception` incident to the bounded technical evidence a diagnosis may
 * send: validated tokens, counts and UTC timestamps for one Organization, service, environment
 * and release, plus the server-allowlisted code locations whose fingerprint matches the group.
 */
import { exceptionFingerprint, isErrorType, isLocationId, RUNTIMES, type Runtime } from './index'

/** Structural subset of `ExceptionGroup` from `@kit/production-alerts`. */
export interface DiagnosableGroup {
  scope: { orgId: string; service: string; environment: string }
  fingerprint: string
  count: number
  firstObservedAt: string
  lastObservedAt: string
  errorTypes: readonly string[]
  runtimes: readonly string[]
  releases: readonly {
    release: string
    count: number
    firstObservedAt: string
    lastObservedAt: string
  }[]
  truncated: boolean
}

/** One code location the server approves for a release, as a `kit.location` identifier. */
export interface SourceCandidate {
  location: string
  runtime: Runtime
}

/** Server-owned candidates for one Organization, service, environment and release. */
export interface ReleaseSources {
  orgId: string
  service: string
  environment: string
  release: string
  candidates: readonly SourceCandidate[]
}

/** Exactly what the prompt carries. */
export interface DiagnosisEvidence {
  service: string
  environment: string
  release: string
  releaseOccurrences: number
  releaseFirstObservedAt: string
  releaseLastObservedAt: string
  groupOccurrences: number
  errorTypes: string[]
  runtimes: Runtime[]
  truncated: boolean
  /** Allowlisted locations from which the group fingerprint recomputes. */
  candidates: SourceCandidate[]
}

export const MAX_CANDIDATES_PER_RELEASE = 32
const MAX_GROUP_ERROR_TYPES = 8

const ORG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/
const FINGERPRINT = /^[0-9a-f]{32}$/
const ERROR_TYPE = /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/

const isOrgId = (value: unknown): value is string => typeof value === 'string' && ORG_ID.test(value)
const isName = (value: unknown): value is string => typeof value === 'string' && NAME.test(value)
export const isRelease = (value: unknown): value is string =>
  typeof value === 'string' && RELEASE.test(value)
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isRuntime = (value: unknown): value is Runtime =>
  (RUNTIMES as readonly unknown[]).includes(value)

function isInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

/** Validates one allowlist entry; returns a frozen copy or throws a `TypeError`. */
export function readReleaseSources(entry: ReleaseSources): ReleaseSources {
  const { orgId, service, environment, release, candidates } = entry ?? {}
  if (
    !(
      isOrgId(orgId) &&
      isName(service) &&
      isName(environment) &&
      isRelease(release) &&
      Array.isArray(candidates)
    ) ||
    candidates.length > MAX_CANDIDATES_PER_RELEASE
  ) {
    throw new TypeError('diagnosis sources entry is invalid')
  }
  const seen = new Set<string>()
  const kept: SourceCandidate[] = []
  for (const candidate of candidates) {
    const { location, runtime } = candidate ?? {}
    if (!(isLocationId(location) && isRuntime(runtime)) || seen.has(`${runtime}|${location}`)) {
      throw new TypeError('diagnosis source candidate is invalid')
    }
    seen.add(`${runtime}|${location}`)
    kept.push(Object.freeze({ location, runtime }))
  }
  return Object.freeze({ orgId, service, environment, release, candidates: Object.freeze(kept) })
}

export function sourcesKey(
  scope: { orgId: string; service: string; environment: string },
  release: string,
) {
  // `|` never occurs in a valid token, so the key is unambiguous.
  return `${scope.orgId}|${scope.service}|${scope.environment}|${release}`
}

/**
 * The evidence for `release` (default: the newest release the group kept), or `undefined` when
 * the group is malformed, empty or did not see that release. Nothing outside the declared fields
 * is read, so extra properties on the group never reach the prompt.
 */
export async function collectEvidence(
  group: DiagnosableGroup,
  release: string | undefined,
  sources: ReadonlyMap<string, ReleaseSources>,
): Promise<DiagnosisEvidence | undefined> {
  const valid = readGroup(group)
  if (!valid) return undefined
  const { scope, count, errorTypes, runtimes, releases, truncated } = valid
  const seen = readRelease(releases, release ?? releases[releases.length - 1]?.release, count)
  if (!seen) return undefined
  const allowed = sources.get(sourcesKey(scope, seen.release))?.candidates ?? []
  const candidates: SourceCandidate[] = []
  for (const candidate of allowed) {
    if (await confirms(candidate, valid)) {
      candidates.push({ location: candidate.location, runtime: candidate.runtime })
    }
  }
  return {
    service: scope.service,
    environment: scope.environment,
    release: seen.release,
    releaseOccurrences: seen.count,
    releaseFirstObservedAt: seen.firstObservedAt,
    releaseLastObservedAt: seen.lastObservedAt,
    groupOccurrences: count,
    errorTypes: [...new Set(errorTypes)].sort(),
    runtimes: [...new Set(runtimes)].sort(),
    truncated,
    candidates,
  }
}

type ValidGroup = DiagnosableGroup & { errorTypes: readonly string[]; runtimes: readonly Runtime[] }

function readGroup(group: DiagnosableGroup): ValidGroup | undefined {
  const { scope, fingerprint, count, errorTypes, runtimes, releases, truncated } = group ?? {}
  const { orgId, service, environment } = scope ?? {}
  const valid =
    isOrgId(orgId) &&
    isName(service) &&
    isName(environment) &&
    typeof fingerprint === 'string' &&
    FINGERPRINT.test(fingerprint) &&
    isCount(count) &&
    typeof truncated === 'boolean' &&
    isList(errorTypes, MAX_GROUP_ERROR_TYPES) &&
    errorTypes.every((type) => typeof type === 'string' && ERROR_TYPE.test(type)) &&
    isList(runtimes, RUNTIMES.length) &&
    runtimes.every(isRuntime) &&
    Array.isArray(releases)
  return valid
    ? {
        scope: { orgId, service, environment },
        fingerprint,
        count,
        firstObservedAt: group.firstObservedAt,
        lastObservedAt: group.lastObservedAt,
        errorTypes,
        runtimes: runtimes as readonly Runtime[],
        releases,
        truncated,
      }
    : undefined
}

function isList(value: unknown, max: number): value is readonly unknown[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= max
}

function readRelease(
  releases: DiagnosableGroup['releases'],
  wanted: string | undefined,
  total: number,
): DiagnosableGroup['releases'][number] | undefined {
  const seen = releases.find((entry) => entry?.release === wanted)
  return seen &&
    isRelease(seen.release) &&
    isCount(seen.count) &&
    seen.count <= total &&
    isInstant(seen.firstObservedAt) &&
    isInstant(seen.lastObservedAt) &&
    seen.firstObservedAt <= seen.lastObservedAt
    ? seen
    : undefined
}

/** True when the group fingerprint recomputes from this location for one of its runtimes and types. */
async function confirms(candidate: SourceCandidate, group: ValidGroup): Promise<boolean> {
  if (!group.runtimes.includes(candidate.runtime)) return false
  for (const errorType of group.errorTypes) {
    if (!isErrorType(errorType)) continue
    const recomputed = await exceptionFingerprint({
      serviceName: group.scope.service,
      runtime: candidate.runtime,
      errorType,
      location: candidate.location,
    })
    if (recomputed === group.fingerprint) return true
  }
  return false
}
