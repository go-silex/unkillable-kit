import { ConfigError } from './config'
import { runProductionAlerts } from './run'

export {
  type ExceptionEvidence,
  type ExceptionGroup,
  type ExceptionGrouping,
  type ExceptionOccurrence,
  type ExceptionRelease,
  groupExceptions,
  type IncidentScope,
  type Runtime,
  type ScopeOverflow,
  type TimeRange,
} from './incident-groups'
export {
  type Coverage,
  DEFAULT_INCIDENT_POLICY,
  type EvidenceStatus,
  type IncidentPolicy,
  type RateRule,
  readIncidentPolicy,
  type ScopeMeasurement,
  type SeriesMeasurement,
  type SignalEvidence,
} from './incident-policy'
export type {
  AppliedWindow,
  Incident,
  IncidentBook,
  IncidentCapacity,
  IncidentLimit,
  IncidentOverflow,
  IncidentReport,
  IncidentSignal,
  IncidentStep,
  IncidentTransition,
  KeyedEvidence,
  MeasuredWindow,
  TransitionKind,
  UntrackedExceptions,
} from './incident-types'
export { advanceIncidents, EMPTY_INCIDENT_BOOK } from './incidents'

const HEARTBEAT_GRACE_MS = 5 * 60_000

export type ProductionAlertsEnv = {
  PRODUCTION_ALERTS_CONFIG: string
  PRODUCTION_ALERTS_CF_ACCOUNT_ID: string
  PRODUCTION_ALERTS_CF_TOKEN: string
  SLACK_FLINT_BOT_TOKEN: string
  SLACK_CHANNEL_BUGS_ALERT: string
  PRODUCTION_ALERTS_HEARTBEAT_URL: string
}

function heartbeatUrl(value: string): URL {
  // URL parsing can normalize empty userinfo and an empty fragment away.
  const authority = /^https:\/\/([^/?#\\]+)/i.exec(value)?.[1]
  if (authority && !authority.includes('@') && !/[#\s\\]/.test(value)) {
    try {
      return new URL(value)
    } catch {
      // Never retain URL parser errors, which can include the secret input.
    }
  }
  throw new Error('Missing or invalid PRODUCTION_ALERTS_HEARTBEAT_URL')
}

async function postHeartbeat(url: URL, deadline: number): Promise<void> {
  // Workers can retain the evaluation's last I/O timestamp until the next timer turn.
  await new Promise<void>((resume) => setTimeout(resume, 0))
  const remaining = deadline - Date.now()
  if (remaining <= 0)
    throw new Error('Production alerts heartbeat deadline expired after evaluation')

  const signal = AbortSignal.timeout(remaining)
  let response: Response
  try {
    response = await fetch(url, { method: 'POST', redirect: 'manual', signal })
  } catch {
    if (signal.aborted) throw new Error('Production alerts heartbeat timed out')
    throw new Error('Production alerts heartbeat failed')
  }
  if (signal.aborted || Date.now() >= deadline)
    throw new Error('Production alerts heartbeat timed out')
  if (!response.ok) throw new Error('Production alerts heartbeat failed')
}

export async function scheduled(
  { scheduledTime }: { scheduledTime: number },
  env: ProductionAlertsEnv,
): Promise<void> {
  const deadline = scheduledTime + HEARTBEAT_GRACE_MS
  const url = heartbeatUrl(env.PRODUCTION_ALERTS_HEARTBEAT_URL)

  const result = await runProductionAlerts(env.PRODUCTION_ALERTS_CONFIG, env, {
    now: new Date(scheduledTime),
    fetch: fetch.bind(globalThis),
    dryRun: false,
  }).catch((error: unknown) => {
    if (error instanceof ConfigError) throw error
    throw new Error('Unexpected production alerts evaluation failure')
  })
  if (result.errors.length) {
    throw new Error(`Production alerts evaluation failed: ${result.errors.join('; ')}`)
  }
  await postHeartbeat(url, deadline)
}

export { compareReleases } from './regression'
export {
  type ChangeThreshold,
  DEFAULT_REGRESSION_THRESHOLDS,
  MAX_RELEASE_DEPLOYMENTS,
  MAX_RELEASE_SAMPLES,
  type RegressionThresholds,
  type RegressionThresholdsInput,
  type ReleaseComparison,
  type ReleaseComparisonInput,
  type ReleaseDeployment,
  type ReleaseEvidence,
  type ReleaseInvalidReason,
  type ReleaseMeasurement,
  type ReleaseMeasurementResult,
  type ReleaseSample,
  type ReleaseScope,
  type ReleaseWindow,
  regressionThresholds,
} from './regression-types'
