import type {
  CollectedGroup,
  ExceptionEvidence,
  ExceptionOccurrence,
  IncidentScope,
  Interval,
} from './incident-groups'
import type { EvidenceStatus, ScopeMeasurement, SignalEvidence } from './incident-policy'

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
  /**
   * Windows applied to this incident that may still be replayed, oldest first. They skip
   * duplicates, count each occurrence once and decide recovery.
   */
  windows: AppliedWindow[]
  /** Windows starting before this instant are ignored; raised when old windows are dropped. */
  floor: string | null
  /**
   * End of the latest breach window, or window that counted occurrences, ever applied, including
   * windows dropped since. A resolved incident is kept until the lateness horizon passes it: any
   * window overlapping that evidence then starts before the horizon and is stale.
   */
  replayUntil: string
}

/** One applied window: its evidence status and whether it counted exception occurrences. */
export type AppliedWindow = TimeRange & { status: EvidenceStatus; counted: boolean }

export type IncidentBook = { version: 1; incidents: Incident[] }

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

export type IncidentLimit =
  | 'maxIncidents'
  | 'maxIncidentsPerScope'
  | 'maxRetainedIncidents'
  | 'maxRetainedPerScope'

/** Openings and reopenings refused in one scope during one step. */
export type IncidentOverflow = {
  scope: IncidentScope
  /** Breaching keys without an incident that could not open one. */
  droppedIncidents: number
  /** Recurrences of resolved incidents that could not reopen; the incident stays resolved. */
  droppedReopenings: number
  /** Occurrences of the dropped exception keys. */
  droppedOccurrences: number
  /** Every limit that refused at least one of them. */
  limits: IncidentLimit[]
}

/** Book usage after the step; a scope without incidents has no row and uses nothing. */
export type IncidentCapacity = {
  open: number
  retained: number
  limits: Record<IncidentLimit, number>
  scopes: { scope: IncidentScope; open: number; retained: number }[]
}

/** Exception groups below the recurrence threshold that have no incident. */
export type UntrackedExceptions = { scope: IncidentScope; groups: number; occurrences: number }

export type IncidentReport = {
  /** The window started more than `maxLatenessMs` before `now` and was ignored. */
  stale: boolean
  /** Counters of each measured scope, and the evidence of every incident after the step. */
  evidence: KeyedEvidence[]
  overflow: IncidentOverflow[]
  /**
   * Usage against the limits after the step. On a stale window the book is returned unchanged,
   * but usage already leaves out incidents the horizon has expired.
   */
  capacity: IncidentCapacity
  untracked: UntrackedExceptions[]
  rejectedScopes: number
  rejectedOccurrences: number
}

export type IncidentStep = {
  book: IncidentBook
  transitions: IncidentTransition[]
  report: IncidentReport
}

export type Applied = Interval & { status: EvidenceStatus; counted: boolean }

/** Result of applying a window to a known incident; `recurred` must pass admission to reopen. */
export type Outcome = IncidentTransition | 'recurred' | undefined

export type Work = Omit<Incident, 'windows' | 'floor' | 'replayUntil'> & {
  windows: Applied[]
  floor: number
  replayUntil: number
}

export type Candidate = {
  key: string
  scope: IncidentScope
  signal: IncidentSignal
  fingerprint: string | null
  evidence: SignalEvidence
  group: CollectedGroup | undefined
}
