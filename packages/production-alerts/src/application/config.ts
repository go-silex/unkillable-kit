import { ConfigError } from '../config'
import { type IncidentScope, scopeKey, validScope } from '../incident-groups'
import { type IncidentPolicy, readIncidentPolicy } from '../incident-policy'
import { type RegressionThresholds, regressionThresholds } from '../regression-types'
import { record } from '../types'

export const WINDOW_MS = 5 * 60_000
export const MAX_APPLICATION_TARGETS = 10

/** One monitored Organization, service and environment, with trusted display labels. */
export type ApplicationTarget = IncidentScope & {
  /** Display name of the application, from server configuration only. */
  application: string
  /** Display label of the environment, from server configuration only. */
  environmentLabel: string
  /** Whether every `kit.exception` record reaches the store; `partial` never proves health. */
  exceptions: 'complete' | 'partial'
}

export type ApplicationAlertsConfig = {
  /** Name of the single evaluation state; one writer per name. */
  evaluator: string
  targets: ApplicationTarget[]
  policy: IncidentPolicy
  /** `null` disables release comparison. */
  regression: RegressionThresholds | null
  regressionWindowMs: number
  ingestionDelayMs: number
  maxCatchUpWindows: number
  maxOccurrencesPerWindow: number
  deliveryRetentionMs: number
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const EVALUATOR = /^[a-z0-9][a-z0-9-]{0,47}$/
/** Letters, digits, spaces and a few punctuation marks; no Slack markup, links or mentions. */
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N} .'’()-]{0,62}[\p{L}\p{N}).])?$/u

/**
 * Policy defaults sized for one 5-minute window per tick and a single bounded state row. The
 * book-wide limits default to the per-scope limits times the number of targets.
 */
const POLICY_DEFAULTS = {
  maxWindowMs: WINDOW_MS,
  maxLatenessMs: 2 * HOUR,
  maxIncidentsPerScope: 10,
  maxRetainedPerScope: 20,
  maxReleases: 5,
}
const POLICY_CAPS = { maxLatenessMs: 6 * HOUR, maxReleases: 5 }
/**
 * Serialized upper bounds of one incident without its windows (validated tokens of at most 64
 * characters, 4 error types, 5 releases) and of one applied window; checked by a package test.
 */
export const INCIDENT_BYTES = 3_000
export const APPLIED_WINDOW_BYTES = 120
/** Under the 1.5 MB `book_json` CHECK, with room for the JSON envelope. */
const BOOK_BUDGET_BYTES = 1_400_000

const KEYS = [
  'evaluator',
  'targets',
  'incidents',
  'regression',
  'regressionWindowMinutes',
  'ingestionDelayMinutes',
  'maxCatchUpWindows',
  'maxOccurrencesPerWindow',
  'deliveryRetentionDays',
]
const TARGET_KEYS = [
  'orgId',
  'service',
  'environment',
  'application',
  'environmentLabel',
  'exceptions',
]

function integer(value: unknown, fallback: number, min: number, max: number, key: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new ConfigError(`${key} must be an integer from ${min} to ${max}`)
  return value
}

function closed(value: unknown, keys: readonly string[], key: string): Record<string, unknown> {
  const object = record(value)
  if (!object || Array.isArray(value) || Object.keys(object).some((name) => !keys.includes(name)))
    throw new ConfigError(`${key} must be an object with only ${keys.join(', ')}`)
  return object
}

function label(value: unknown, key: string): string {
  if (typeof value !== 'string' || !LABEL.test(value))
    throw new ConfigError(`${key} must be 1 to 64 letters, digits, spaces or . ' ( ) -`)
  return value
}

function readTarget(value: unknown, index: number): ApplicationTarget {
  const key = `targets[${index}]`
  const input = closed(value, TARGET_KEYS, key)
  const scope = validScope({
    orgId: input.orgId,
    service: input.service,
    environment: input.environment,
  })
  if (!scope) throw new ConfigError(`${key} needs a valid orgId, service and environment`)
  const exceptions = input.exceptions ?? 'complete'
  if (exceptions !== 'complete' && exceptions !== 'partial')
    throw new ConfigError(`${key}.exceptions must be complete or partial`)
  return {
    ...scope,
    application: label(input.application, `${key}.application`),
    environmentLabel: label(input.environmentLabel, `${key}.environmentLabel`),
    exceptions,
  }
}

/**
 * Book-wide limits must never bind before a scope's own limits, so one Organization's incidents
 * cannot refuse another's; the retained book must fit its state row at the lateness horizon.
 */
function readPolicy(value: unknown, targets: number): IncidentPolicy {
  const input = value === undefined ? {} : record(value)
  if (!input || Array.isArray(value)) throw new ConfigError('incidents must be an object')
  const perScope = { ...POLICY_DEFAULTS, ...input }
  // Invalid per-scope values make the defaults invalid too; the policy reader reports them.
  const policy = readIncidentPolicy({
    maxIncidents: targets * Number(perScope.maxIncidentsPerScope),
    maxRetainedIncidents: targets * Number(perScope.maxRetainedPerScope),
    ...perScope,
  })
  if (policy.maxWindowMs !== WINDOW_MS)
    throw new ConfigError(`incidents.maxWindowMs must be ${WINDOW_MS}`)
  if (policy.maxLatenessMs > POLICY_CAPS.maxLatenessMs)
    throw new ConfigError(`incidents.maxLatenessMs must not exceed ${POLICY_CAPS.maxLatenessMs}`)
  if (policy.maxReleases > POLICY_CAPS.maxReleases)
    throw new ConfigError(`incidents.maxReleases must not exceed ${POLICY_CAPS.maxReleases}`)
  if (
    policy.maxIncidents < targets * policy.maxIncidentsPerScope ||
    policy.maxRetainedIncidents < targets * policy.maxRetainedPerScope
  )
    throw new ConfigError(
      'incidents.maxIncidents and maxRetainedIncidents must cover every target at its per-scope limits',
    )
  const windows = policy.maxLatenessMs / WINDOW_MS + 2
  if (
    policy.maxRetainedIncidents * (INCIDENT_BYTES + windows * APPLIED_WINDOW_BYTES) >
    BOOK_BUDGET_BYTES
  )
    throw new ConfigError(
      'incidents.maxRetainedIncidents and maxLatenessMs exceed the stored incident book budget',
    )
  return policy
}

function readRegression(value: unknown): RegressionThresholds | null {
  if (value === null || value === undefined) return null
  if (!record(value) || Array.isArray(value)) throw new ConfigError('regression must be an object')
  try {
    return regressionThresholds(value as Parameters<typeof regressionThresholds>[0])
  } catch (error) {
    if (error instanceof ConfigError) throw error
    throw new ConfigError('regression thresholds are invalid')
  }
}

/** Parses the server-side JSON configuration; throws `ConfigError` on any invalid value. */
export function readApplicationAlertsConfig(text: string): ApplicationAlertsConfig {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ConfigError('Application alerts configuration is not valid JSON')
  }
  const input = closed(parsed, KEYS, 'configuration')
  if (typeof input.evaluator !== 'string' || !EVALUATOR.test(input.evaluator))
    throw new ConfigError('evaluator must be 1 to 48 lowercase letters, digits or -')
  if (
    !Array.isArray(input.targets) ||
    input.targets.length < 1 ||
    input.targets.length > MAX_APPLICATION_TARGETS
  )
    throw new ConfigError(`targets must list 1 to ${MAX_APPLICATION_TARGETS} targets`)
  const targets = input.targets.map(readTarget)
  if (new Set(targets.map(scopeKey)).size !== targets.length)
    throw new ConfigError('targets must not repeat an Organization, service and environment')
  const policy = readPolicy(input.incidents, targets.length)
  const maxCatchUpWindows = integer(input.maxCatchUpWindows, 12, 1, 36, 'maxCatchUpWindows')
  if (maxCatchUpWindows * WINDOW_MS > policy.maxLatenessMs)
    throw new ConfigError('maxCatchUpWindows must fit within incidents.maxLatenessMs')
  const ingestionDelayMs =
    integer(input.ingestionDelayMinutes, 2, 0, 30, 'ingestionDelayMinutes') * MINUTE
  // A closed window must still start after the lateness horizon on every aligned tick.
  if (policy.maxLatenessMs < ingestionDelayMs + 2 * WINDOW_MS)
    throw new ConfigError(
      'incidents.maxLatenessMs must exceed ingestionDelayMinutes by at least two windows',
    )
  return {
    evaluator: input.evaluator,
    targets,
    policy,
    regression: readRegression(input.regression),
    regressionWindowMs:
      integer(input.regressionWindowMinutes, 60, 15, 180, 'regressionWindowMinutes') * MINUTE,
    ingestionDelayMs,
    maxCatchUpWindows,
    maxOccurrencesPerWindow: integer(
      input.maxOccurrencesPerWindow,
      200,
      10,
      1_000,
      'maxOccurrencesPerWindow',
    ),
    deliveryRetentionMs:
      integer(input.deliveryRetentionDays, 7, 1, 30, 'deliveryRetentionDays') * DAY,
  }
}
