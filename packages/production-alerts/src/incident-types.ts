import type {
  CollectedGroup,
  ExceptionEvidence,
  ExceptionOccurrence,
  IncidentScope,
  Interval,
} from './incident-groups'
import type { ScopeMeasurement, SignalEvidence } from './incident-policy'

export type IncidentSignal = 'http5xx' | 'failures' | 'exception'
export type TimeRange = { start: string; end: string }

export type Incident = {
  /** Stable record identity: the key and the start of the window that first opened it. */
  id: string
  /** Organization, service, environment and signal (or fingerprint), `|`-separated. */
  key: string
  scope: IncidentScope
  signal: IncidentSignal
  fingerprint: string | null
  status: 'open' | 'resolved'
  /** 1 when opened, incremented on each recurrence. */
  episode: number
  /** Start of the window that opened the current episode. */
  openedAt: string
  firstBreachAt: string
  lastBreachAt: string
  lastEvidenceAt: string
  recoveryStartedAt: string | null
  resolvedAt: string | null
  /** Distinct breach windows applied; overlapping windows each count once. */
  breachWindows: number
  /** The breach window with the highest count. */
  peak: { count: number; invocations: number | null; window: TimeRange }
  /** Occurrences counted once each over every applied window (exception incidents only). */
  exceptions: ExceptionEvidence | null
  /** Bounded, merged ranges used to skip duplicates and to count each occurrence once. */
  breaches: TimeRange[]
  healthy: TimeRange[]
  counted: TimeRange[]
}

export type IncidentBook = { version: 1; latestEnd: string | null; incidents: Incident[] }

/** Half-open UTC window `[start, end)` with every measured scope and its exception records. */
export type MeasuredWindow = {
  start: string
  end: string
  scopes: readonly ScopeMeasurement[]
  exceptions: readonly ExceptionOccurrence[]
}

export type TransitionKind = 'opened' | 'continued' | 'recovered' | 'reopened'

export type IncidentTransition = {
  /** Idempotency key: one `opened`, `recovered` or `reopened` per incident episode. */
  id: string
  kind: TransitionKind
  /** `continued` is state only; the other kinds are the notifications to deliver. */
  notify: boolean
  incidentId: string
  key: string
  scope: IncidentScope
  signal: IncidentSignal
  fingerprint: string | null
  episode: number
  window: TimeRange
  evidence: SignalEvidence
}

export type KeyedEvidence = SignalEvidence & {
  key: string
  scope: IncidentScope
  signal: IncidentSignal
  fingerprint: string | null
}

export type IncidentOverflow = {
  scope: IncidentScope
  /** Breaching keys that could not open an incident because of the limits. */
  droppedIncidents: number
  droppedOccurrences: number
}

export type IncidentReport = {
  /** The window ended before the lateness horizon and was ignored. */
  stale: boolean
  evidence: KeyedEvidence[]
  overflow: IncidentOverflow[]
  rejectedScopes: number
  rejectedOccurrences: number
}

export type IncidentStep = {
  book: IncidentBook
  transitions: IncidentTransition[]
  report: IncidentReport
}

export type Work = Omit<Incident, 'breaches' | 'healthy' | 'counted'> & {
  breaches: Interval[]
  healthy: Interval[]
  counted: Interval[]
}

export type Candidate = {
  key: string
  scope: IncidentScope
  signal: IncidentSignal
  fingerprint: string | null
  evidence: SignalEvidence
  group: CollectedGroup | undefined
}
