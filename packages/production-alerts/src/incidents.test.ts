/// <reference types="node" />
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ConfigError } from './config'
import { type ExceptionOccurrence, groupExceptions } from './incident-groups'
import {
  DEFAULT_INCIDENT_POLICY,
  readIncidentPolicy,
  type ScopeMeasurement,
} from './incident-policy'
import type { IncidentBook, IncidentStep, MeasuredWindow } from './incident-types'
import { advanceIncidents, EMPTY_INCIDENT_BOOK } from './incidents'

const BASE = Date.parse('2026-03-10T12:00:00.000Z')
const NOW = '2026-03-11T12:00:00.000Z' // minute 1440
const at = (minutes: number) => new Date(BASE + minutes * 60_000).toISOString()
const scopeA = { orgId: 'org_a', service: 'example-api', environment: 'production' }
const scopeB = { orgId: 'org_b', service: 'example-api', environment: 'production' }
const FP1 = '0123456789abcdef0123456789abcdef'
const FP2 = 'fedcba9876543210fedcba9876543210'
const policy = readIncidentPolicy()

type Counts = { invocations: number; http5xx?: number; failures?: number }

function scope(
  counts: Counts | 'missing',
  options: {
    scope?: typeof scopeA
    coverage?: 'complete' | 'partial'
    exceptions?: ScopeMeasurement['exceptions']
  } = {},
): ScopeMeasurement {
  return {
    ...(options.scope ?? scopeA),
    series:
      counts === 'missing'
        ? { coverage: 'missing' }
        : {
            coverage: options.coverage ?? 'complete',
            invocations: counts.invocations,
            http5xx: counts.http5xx ?? 0,
            failures: counts.failures ?? 0,
          },
    exceptions: options.exceptions ?? 'complete',
  }
}

function occurrence(
  minute: number,
  overrides: Partial<ExceptionOccurrence> = {},
): ExceptionOccurrence {
  return {
    ...scopeA,
    observedAt: at(minute),
    fingerprint: FP1,
    errorType: 'TypeError',
    runtime: 'server',
    release: '1.4.0',
    ...overrides,
  }
}

function window(
  start: number,
  end: number,
  scopes: ScopeMeasurement[],
  exceptions: ExceptionOccurrence[] = [],
): MeasuredWindow {
  return { start: at(start), end: at(end), scopes, exceptions }
}

function run(
  windows: MeasuredWindow[],
  book: IncidentBook = EMPTY_INCIDENT_BOOK,
  rules = policy,
  now: string | null = NOW,
) {
  const steps: IncidentStep[] = []
  let current = book
  for (const measured of windows) {
    const step = advanceIncidents(current, measured, rules, now ?? measured.end)
    steps.push(step)
    current = step.book
  }
  return {
    book: current,
    steps,
    kinds: steps.map((step) => step.transitions.map((t) => `${t.signal}:${t.kind}`)),
  }
}

const healthy = (start: number, end: number) => window(start, end, [scope({ invocations: 100 })])
const failing = (start: number, end: number) =>
  window(start, end, [scope({ invocations: 100, http5xx: 10 })])

test('opens once, continues silently and recovers after contiguous healthy coverage', () => {
  const { book, kinds, steps } = run([
    failing(0, 20),
    failing(15, 35),
    healthy(30, 50), // starts before the last breach ended: no recovery evidence
    healthy(45, 65),
    healthy(60, 80),
  ])
  assert.deepEqual(kinds, [
    ['http5xx:opened'],
    ['http5xx:continued'],
    [],
    [],
    ['http5xx:recovered'],
  ])
  assert.deepEqual(
    steps.flatMap((step) => step.transitions.map((t) => t.notify)),
    [true, false, true],
  )
  const [incident] = book.incidents
  assert.equal(incident.status, 'resolved')
  assert.equal(incident.recoveryStartedAt, at(45))
  assert.equal(incident.resolvedAt, at(80))
  assert.equal(incident.breachWindows, 2)
  assert.equal(incident.id, `org_a|example-api|production|http5xx@${at(0)}`)
})

test('a duplicate window is idempotent and returns the same book', () => {
  const first = run([failing(0, 20), healthy(20, 40)])
  const again = run([healthy(20, 40), failing(0, 20), failing(5, 15)], first.book)
  assert.deepEqual(again.kinds, [[], [], []])
  assert.deepEqual(again.book, first.book)
})

test('silence, missing coverage, no traffic, low traffic and partial data never resolve', () => {
  const rateOnly = readIncidentPolicy({ http5xx: { rateBps: 500, minInvocations: 20 } })
  const { book, steps } = run(
    [
      window(0, 20, [scope({ invocations: 100, http5xx: 10 })]),
      window(20, 40, [scope('missing')]),
      window(40, 60, []),
      window(60, 80, [scope({ invocations: 0 })]),
      window(80, 100, [scope({ invocations: 19 })]),
      window(100, 120, [scope({ invocations: 500, http5xx: 1 }, { coverage: 'partial' })]),
      window(200, 220, [scope({ invocations: 100 })]),
    ],
    EMPTY_INCIDENT_BOOK,
    rateOnly,
  )
  const statuses = steps.map(
    (step) => step.report.evidence.find((e) => e.signal === 'http5xx')?.status,
  )
  assert.deepEqual(statuses, [
    'breach',
    'missing',
    'missing',
    'no-traffic',
    'low-traffic',
    'partial',
    'healthy',
  ])
  assert.equal(book.incidents[0].status, 'open')
  assert.deepEqual(book.incidents[0].windows.at(-1), {
    start: at(200),
    end: at(220),
    status: 'healthy',
    counted: false,
  })
})

test('a gap in healthy coverage restarts the recovery period', () => {
  const { book } = run([
    failing(0, 20),
    healthy(20, 45),
    window(45, 50, [scope('missing')]),
    healthy(50, 75),
  ])
  assert.equal(book.incidents[0].status, 'open')
  const { book: recovered, kinds } = run([healthy(75, 80)], book)
  assert.deepEqual(kinds, [['http5xx:recovered']])
  assert.equal(recovered.incidents[0].recoveryStartedAt, at(50))
})

test('threshold edges: absolute counts, exact rates and the invocation floor', () => {
  const rules = readIncidentPolicy({
    http5xx: { count: 5, rateBps: 500, minInvocations: 20 },
    failures: { rateBps: 1_000, minInvocations: 20 },
  })
  const evaluate = (counts: Counts, coverage: 'complete' | 'partial' = 'complete') => {
    const report = advanceIncidents(
      EMPTY_INCIDENT_BOOK,
      window(0, 20, [scope(counts, { coverage })]),
      rules,
      NOW,
    ).report
    return report.evidence.map((e) => `${e.signal}:${e.status}`).join(' ')
  }
  assert.equal(evaluate({ invocations: 1_000, http5xx: 4 }), 'failures:healthy http5xx:healthy')
  assert.equal(evaluate({ invocations: 1_000, http5xx: 5 }), 'failures:healthy http5xx:breach')
  // 4/80 = exactly 5%, 3/80 just below.
  assert.equal(evaluate({ invocations: 80, http5xx: 4 }), 'failures:healthy http5xx:breach')
  assert.equal(evaluate({ invocations: 80, http5xx: 3 }), 'failures:healthy http5xx:healthy')
  // 2/20 = 10% at the invocation floor; 19 invocations are below it.
  assert.equal(evaluate({ invocations: 20, failures: 2 }), 'failures:breach http5xx:healthy')
  assert.equal(
    evaluate({ invocations: 19, failures: 19 }),
    'failures:low-traffic http5xx:low-traffic',
  )
  // Sampled counts are lower bounds: a count can breach, a rate is never inferred.
  assert.equal(
    evaluate({ invocations: 10, http5xx: 5 }, 'partial'),
    'failures:partial http5xx:breach',
  )
  assert.equal(
    evaluate({ invocations: 40, failures: 39 }, 'partial'),
    'failures:partial http5xx:partial',
  )
})

test('HTTP 5xx and execution failures open separate incidents', () => {
  const { kinds, book } = run([
    window(0, 20, [scope({ invocations: 100, failures: 10 })]),
    window(20, 40, [scope({ invocations: 100, http5xx: 10, failures: 10 })]),
  ])
  assert.deepEqual(kinds, [['failures:opened'], ['failures:continued', 'http5xx:opened']])
  assert.deepEqual(
    book.incidents.map((incident) => incident.signal),
    ['failures', 'http5xx'],
  )
})

test('a burst of one fingerprint opens one incident and counts each occurrence once', () => {
  const burst = Array.from({ length: 1_000 }, (_, index) =>
    occurrence(index % 30, { release: index < 600 ? '1.4.0' : '1.4.1' }),
  )
  const scopes = [scope({ invocations: 5_000 })]
  const { book, kinds } = run([
    window(
      0,
      20,
      scopes,
      burst.filter((o) => o.observedAt < at(20)),
    ),
    window(
      10,
      30,
      scopes,
      burst.filter((o) => o.observedAt >= at(10)),
    ),
    window(0, 30, scopes, burst),
  ])
  assert.deepEqual(kinds, [['exception:opened'], ['exception:continued'], []])
  const [incident] = book.incidents
  assert.equal(incident.exceptions?.count, 1_000)
  assert.equal(incident.exceptions?.firstObservedAt, at(0))
  assert.equal(incident.exceptions?.lastObservedAt, at(29))
  assert.deepEqual(
    incident.exceptions?.releases.map((r) => [r.release, r.count]),
    [
      ['1.4.0', 600],
      ['1.4.1', 400],
    ],
  )
})

test('reordered overlapping windows count the same occurrences once', () => {
  const all = [0, 4, 9, 14, 18, 22, 27, 33, 38].map((minute) => occurrence(minute))
  const windows = [
    [0, 20],
    [15, 35],
    [30, 50],
    [10, 40],
  ].map(([start, end]) =>
    window(
      start,
      end,
      [scope({ invocations: 50 })],
      all.filter((o) => o.observedAt >= at(start) && o.observedAt < at(end)),
    ),
  )
  const totals = [
    windows,
    [...windows].reverse(),
    [windows[2], windows[0], windows[3], windows[1]],
  ].map((order) => run(order).book.incidents[0].exceptions?.count)
  assert.deepEqual(totals, [9, 9, 9])
})

test('a recurrence reopens once with a new episode; a late older breach does not', () => {
  const { book, steps, kinds } = run([
    failing(10, 20),
    healthy(20, 40),
    healthy(40, 60),
    failing(0, 15), // late window already followed by confirmed recovery
    failing(90, 110),
    failing(90, 110),
  ])
  assert.deepEqual(kinds, [
    ['http5xx:opened'],
    [],
    ['http5xx:recovered'],
    [],
    ['http5xx:reopened'],
    [],
  ])
  const ids = steps.flatMap((step) => step.transitions.map((t) => t.id))
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(ids[2], `org_a|example-api|production|http5xx@${at(10)}/2/reopened`)
  assert.equal(book.incidents[0].episode, 2)
  assert.equal(book.incidents[0].openedAt, at(90))
})

test('scopes stay separate: same fingerprint in two Organizations, one recovers alone', () => {
  const both = (minute: number) => [occurrence(minute), occurrence(minute, { orgId: scopeB.orgId })]
  const { book, kinds } = run([
    window(
      0,
      20,
      [scope({ invocations: 10 }), scope({ invocations: 10 }, { scope: scopeB })],
      [...both(1), ...both(2)],
    ),
    window(
      20,
      40,
      [scope({ invocations: 10 }), scope({ invocations: 10 }, { scope: scopeB })],
      [occurrence(21, { orgId: scopeB.orgId }), occurrence(22, { orgId: scopeB.orgId })],
    ),
    window(
      40,
      60,
      [scope({ invocations: 10 }), scope({ invocations: 10 }, { scope: scopeB })],
      [occurrence(41, { orgId: scopeB.orgId }), occurrence(42, { orgId: scopeB.orgId })],
    ),
  ])
  assert.deepEqual(kinds, [
    ['exception:opened', 'exception:opened'],
    ['exception:continued'],
    ['exception:recovered', 'exception:continued'],
  ])
  assert.deepEqual(
    book.incidents.map((incident) => [
      incident.scope.orgId,
      incident.status,
      incident.exceptions?.count,
    ]),
    [
      ['org_a', 'resolved', 2],
      ['org_b', 'open', 6],
    ],
  )
})

test('exception health needs complete coverage and measured traffic in the same scope', () => {
  const opened = run([
    window(0, 20, [scope({ invocations: 10 })], [occurrence(1), occurrence(2)]),
  ]).book
  const status = (measured: ScopeMeasurement[]) =>
    advanceIncidents(opened, window(20, 60, measured), policy, NOW).report.evidence.find(
      (e) => e.signal === 'exception',
    )?.status
  assert.equal(status([]), 'missing')
  assert.equal(status([scope({ invocations: 10 }, { exceptions: 'partial' })]), 'partial')
  assert.equal(status([scope({ invocations: 10 }, { exceptions: 'missing' })]), 'missing')
  assert.equal(status([scope({ invocations: 0 })]), 'no-traffic')
  assert.equal(status([scope('missing')]), 'missing')
  assert.equal(status([scope({ invocations: 10 }, { scope: scopeB })]), 'missing')
  assert.equal(status([scope({ invocations: 10 })]), 'healthy')
})

test('cardinality is bounded per scope and in total, with overflow exposed', () => {
  const rules = readIncidentPolicy({ maxIncidents: 3, maxIncidentsPerScope: 2 })
  const fingerprints = ['a', 'b', 'c'].map((c) => c.repeat(32))
  const exceptions = [scopeA, scopeB].flatMap((s) =>
    fingerprints.flatMap((fingerprint, index) =>
      Array.from({ length: 2 + index }, (_, i) => occurrence(i, { ...s, fingerprint })),
    ),
  )
  const step = advanceIncidents(
    EMPTY_INCIDENT_BOOK,
    window(
      0,
      20,
      [scope({ invocations: 10 }), scope({ invocations: 10 }, { scope: scopeB })],
      exceptions,
    ),
    rules,
    NOW,
  )
  // Round-robin by scope, most frequent first.
  assert.deepEqual(
    step.book.incidents.map((incident) => `${incident.scope.orgId}:${incident.fingerprint?.[0]}`),
    ['org_a:b', 'org_a:c', 'org_b:c'],
  )
  assert.deepEqual(
    step.report.overflow.map((o) => [o.scope.orgId, o.droppedIncidents, o.droppedOccurrences]),
    [
      ['org_a', 1, 2],
      ['org_b', 2, 5],
    ],
  )
})

test('decisions keep only validated technical tokens', () => {
  const step = advanceIncidents(
    EMPTY_INCIDENT_BOOK,
    window(
      0,
      20,
      [scope({ invocations: 10 }), { ...scope({ invocations: 1 }), orgId: 'org a' }],
      [
        occurrence(1),
        occurrence(2),
        occurrence(3, { errorType: 'Error: user@example.test not found' }),
        occurrence(4, { release: '1.0 (private build)' }),
        occurrence(5, { fingerprint: 'ABC' }),
        occurrence(6, { observedAt: '2026-03-10T12:06:00Z' }),
        occurrence(25),
      ],
    ),
    policy,
    NOW,
  )
  assert.equal(step.report.rejectedOccurrences, 5)
  assert.equal(step.report.rejectedScopes, 1)
  assert.doesNotMatch(JSON.stringify(step), /example\.test|private build|org a/)
})

test('conflicting measurements of one scope are both ignored', () => {
  const step = advanceIncidents(
    EMPTY_INCIDENT_BOOK,
    window(0, 20, [
      scope({ invocations: 10, http5xx: 9 }),
      scope({ invocations: 10 }),
      scope({ invocations: 10 }),
    ]),
    policy,
    NOW,
  )
  assert.equal(step.report.rejectedScopes, 3)
  assert.deepEqual(step.transitions, [])
})

test('stale windows are ignored and old resolved incidents are pruned', () => {
  const { book } = run([failing(0, 20), healthy(20, 40), healthy(40, 60)])
  const later = advanceIncidents(book, healthy(60 * 24, 60 * 24 + 20), policy, at(60 * 25))
  assert.deepEqual(later.book.incidents, [])
  const stale = advanceIncidents(later.book, failing(0, 60), policy, at(60 * 25))
  assert.equal(stale.report.stale, true)
  assert.equal(stale.book, later.book)
})

test('a broad late breach after recovery reopens and is not masked by a narrower one', () => {
  const { kinds, book } = run([failing(0, 10), healthy(10, 40), failing(5, 60), failing(50, 60)])
  assert.deepEqual(kinds, [['http5xx:opened'], ['http5xx:recovered'], ['http5xx:reopened'], []])
  assert.equal(book.incidents[0].status, 'open')
})

test('time measured without traffic is cut from overlapping healthy windows', () => {
  const idle = window(25, 35, [scope({ invocations: 0 })])
  const { kinds, book } = run([failing(0, 10), healthy(10, 30), idle, healthy(30, 50)])
  assert.deepEqual(kinds, [['http5xx:opened'], [], [], []])
  const resumed = run([healthy(50, 70)], book)
  assert.deepEqual(resumed.kinds, [['http5xx:recovered']])
  assert.equal(resumed.book.incidents[0].recoveryStartedAt, at(35))
})

test('a healthy window replayed after a late breach emits nothing new', () => {
  const { kinds, book } = run([
    failing(0, 10),
    healthy(10, 40),
    healthy(60, 90),
    failing(45, 55), // late, already followed by 30 healthy minutes
    healthy(60, 90),
  ])
  assert.deepEqual(kinds, [['http5xx:opened'], ['http5xx:recovered'], [], [], []])
  assert.equal(book.incidents[0].status, 'resolved')
})

test('a later window of one scope never ages out or drops counts of another scope', () => {
  const rules = readIncidentPolicy({ maxLatenessMs: 60 * 60_000, maxWindowMs: 30 * 60_000 })
  const scopes = [scope({ invocations: 10 })]
  const windowA = window(30, 50, scopes, [occurrence(31), occurrence(32)])
  const windowB = window(80, 90, [scope({ invocations: 10, http5xx: 9 }, { scope: scopeB })])
  const alone = advanceIncidents(EMPTY_INCIDENT_BOOK, windowA, rules, at(90))
  const afterB = advanceIncidents(
    advanceIncidents(EMPTY_INCIDENT_BOOK, windowB, rules, at(90)).book,
    windowA,
    rules,
    at(90),
  )
  const exceptionOf = (book: IncidentBook) =>
    book.incidents.find((incident) => incident.scope.orgId === 'org_a')?.exceptions
  assert.equal(exceptionOf(alone.book)?.count, 2)
  assert.deepEqual(exceptionOf(afterB.book), exceptionOf(alone.book))
})

test('report rows stay bounded: below-threshold fingerprints are summed per scope', () => {
  const exceptions = Array.from({ length: 51 }, (_, index) =>
    occurrence(1, { fingerprint: index.toString(16).padStart(32, '0') }),
  )
  const { report } = advanceIncidents(
    EMPTY_INCIDENT_BOOK,
    window(0, 20, [scope({ invocations: 100 })], exceptions),
    policy,
    NOW,
  )
  assert.deepEqual(
    report.evidence.map((e) => e.signal),
    ['failures', 'http5xx'],
  )
  assert.deepEqual(report.untracked, [{ scope: scopeA, groups: 51, occurrences: 51 }])
})

test('policies never share mutable rules', () => {
  const first = readIncidentPolicy()
  first.http5xx.count = 1
  first.exceptions.minOccurrences = 9
  assert.equal(first.failures.count, 5)
  assert.equal(readIncidentPolicy().http5xx.count, 5)
  assert.equal(readIncidentPolicy().exceptions.minOccurrences, 2)
  assert.ok(Object.isFrozen(DEFAULT_INCIDENT_POLICY.http5xx))
})

test('windows are validated against now and the maximum length', () => {
  assert.throws(
    () => advanceIncidents(EMPTY_INCIDENT_BOOK, failing(20, 20), policy, NOW),
    RangeError,
  )
  assert.throws(
    () => advanceIncidents(EMPTY_INCIDENT_BOOK, failing(0, 7 * 60), policy, NOW),
    RangeError,
  )
  assert.throws(
    () => advanceIncidents(EMPTY_INCIDENT_BOOK, failing(0, 20), policy, at(10)),
    RangeError,
  )
  assert.throws(
    () =>
      advanceIncidents(
        EMPTY_INCIDENT_BOOK,
        { ...failing(0, 20), start: '2026-03-10' },
        policy,
        NOW,
      ),
    RangeError,
  )
})

test('policy validation rejects unknown keys, empty rules and inconsistent limits', () => {
  assert.deepEqual(readIncidentPolicy(), DEFAULT_INCIDENT_POLICY)
  assert.deepEqual(readIncidentPolicy({ failures: { count: 3 } }).failures, {
    count: 3,
    rateBps: null,
    minInvocations: 20,
  })
  for (const input of [
    { unknown: 1 },
    { http5xx: { count: null } },
    { http5xx: { rateBps: 10_001 } },
    { exceptions: { minOccurrences: 0 } },
    { maxWindowMs: 2 * 86_400_000 },
    { maxLatenessMs: 60_000, maxWindowMs: 120_000 },
    { maxLatenessMs: 20 * 60_000, maxWindowMs: 10 * 60_000, recoveryMs: 30 * 60_000 },
    { maxIncidents: 2, maxIncidentsPerScope: 3 },
    { maxRetainedIncidents: 100 },
    { maxRetainedPerScope: 10 },
    { maxIncidents: 300, maxRetainedIncidents: 300, maxRetainedPerScope: 400 },
    [],
  ])
    assert.throws(() => readIncidentPolicy(input), ConfigError)
})

test('groupExceptions aggregates per scope and fingerprint with bounded groups and releases', () => {
  const occurrences = [
    ...['1.0.0', '1.1.0', '1.2.0', '1.3.0'].map((release, index) => occurrence(index, { release })),
    occurrence(5, { release: '1.0.0', runtime: 'browser', errorType: 'RangeError' }),
    occurrence(6, { fingerprint: FP2 }),
    occurrence(7, { orgId: scopeB.orgId }),
  ]
  const grouping = groupExceptions(
    occurrences,
    { start: at(0), end: at(20) },
    { maxGroupsPerScope: 1, maxReleases: 3 },
  )
  assert.deepEqual(
    grouping.groups.map((group) => [group.scope.orgId, group.fingerprint, group.count]),
    [
      ['org_a', FP1, 5],
      ['org_b', FP1, 1],
    ],
  )
  const [first] = grouping.groups
  assert.deepEqual(first.errorTypes, ['RangeError', 'TypeError'])
  assert.deepEqual(first.runtimes, ['browser', 'server'])
  assert.deepEqual(
    first.releases.map((r) => [r.release, r.count, r.firstObservedAt, r.lastObservedAt]),
    [
      ['1.0.0', 2, at(0), at(5)],
      ['1.1.0', 1, at(1), at(1)],
      ['1.3.0', 1, at(3), at(3)],
    ],
  )
  assert.equal(first.truncated, true)
  assert.deepEqual(grouping.overflow, [{ scope: scopeA, droppedGroups: 1, droppedOccurrences: 1 }])
})

test('groupExceptions counts an occurrence on a shared bound only in the later adjacent window', () => {
  const occurrences = [occurrence(9), occurrence(10), occurrence(10, { orgId: scopeB.orgId })]
  const counts = (start: number, end: number) =>
    groupExceptions(
      occurrences,
      { start: at(start), end: at(end) },
      { maxGroupsPerScope: 5, maxReleases: 3 },
    ).groups.map((group) => [group.scope.orgId, group.count])
  assert.deepEqual(counts(0, 10), [['org_a', 1]])
  assert.deepEqual(counts(10, 20), [
    ['org_a', 1],
    ['org_b', 1],
  ])
})

test('intermittent failures beyond the window limit are never counted twice on replay', () => {
  const windows = Array.from({ length: 300 }, (_, index) =>
    window(
      index * 4,
      index * 4 + 2,
      [scope({ invocations: 100, http5xx: 10 })],
      [occurrence(index * 4), occurrence(index * 4 + 1)],
    ),
  )
  const first = run(windows)
  const http = first.book.incidents.find((incident) => incident.signal === 'http5xx')
  const exception = first.book.incidents.find((incident) => incident.signal === 'exception')
  assert.equal(http?.breachWindows, 300)
  assert.equal(exception?.exceptions?.count, 600)
  assert.equal(exception?.windows.length, 288)
  assert.equal(exception?.floor, at(11 * 4 + 2))
  const replay = run(windows, first.book)
  assert.deepEqual(replay.kinds.flat(), [])
  assert.deepEqual(replay.book, first.book)
})

const hourLate = readIncidentPolicy({
  maxLatenessMs: 60 * 60_000,
  maxWindowMs: 40 * 60_000,
  recoveryMs: 20 * 60_000,
})

test('dropping old quiet evidence never lets a replayed healthy window recover', () => {
  const quiet = window(20, 30, [scope({ invocations: 0 })])
  const first = run([failing(0, 10), quiet, healthy(10, 45)], EMPTY_INCIDENT_BOOK, hourLate, at(60))
  assert.deepEqual(first.kinds, [['http5xx:opened'], [], []])
  const other = window(80, 90, [scope({ invocations: 10 }, { scope: scopeB })])
  const later = run([other, healthy(10, 45)], first.book, hourLate, at(90))
  assert.deepEqual(later.kinds, [[], []])
  assert.equal(later.steps[1].report.stale, true)
  assert.equal(later.book.incidents[0].status, 'open')
})

test('adjacent healthy windows still prove recovery after a late rate breach', () => {
  const lateRate = window(5, 25, [scope({ invocations: 40, http5xx: 4 })])
  const { kinds, book } = run([
    failing(0, 10),
    window(10, 40, [scope({ invocations: 140, http5xx: 4 })]),
    healthy(40, 70),
    lateRate,
    healthy(40, 70),
  ])
  assert.deepEqual(kinds, [['http5xx:opened'], ['http5xx:recovered'], [], [], []])
  assert.equal(book.incidents[0].status, 'resolved')
})

test('a resolved incident is kept while its windows can still be replayed', () => {
  const first = run([failing(30, 40), healthy(40, 70)], EMPTY_INCIDENT_BOOK, hourLate, at(70))
  const second = run([healthy(75, 95), failing(70, 75)], first.book, hourLate, at(95))
  assert.deepEqual(second.kinds, [[], []])
  const replay = run([failing(70, 75)], second.book, hourLate, at(100))
  assert.deepEqual(replay.kinds, [[]])
  assert.equal(replay.book.incidents.length, 1)
})

test('overlapping exception windows count the same in either order near the horizon', () => {
  const scopes = [scope({ invocations: 10 })]
  const early = window(
    30,
    50,
    scopes,
    [31, 32, 41, 42].map((minute) => occurrence(minute)),
  )
  const late = window(40, 60, scopes, [occurrence(41), occurrence(42)])
  const forward = run([early, late], EMPTY_INCIDENT_BOOK, hourLate, at(90))
  const backward = run([late, early], EMPTY_INCIDENT_BOOK, hourLate, at(90))
  const evidence = (book: IncidentBook) => book.incidents[0].exceptions
  assert.equal(evidence(forward.book)?.count, 4)
  const straddling = window(20, 40, scopes, [occurrence(21)])
  assert.equal(run([straddling], forward.book, hourLate, at(90)).steps[0].report.stale, true)
  assert.deepEqual(evidence(backward.book), evidence(forward.book))
})

test('a policy whose lateness just covers a recovery period confirms recovery on time', () => {
  const tight = readIncidentPolicy({
    maxLatenessMs: 40 * 60_000,
    maxWindowMs: 10 * 60_000,
    recoveryMs: 30 * 60_000,
  })
  const windows = [failing(0, 10), healthy(10, 20), healthy(20, 30), healthy(30, 40)]
  const { kinds } = run(windows, EMPTY_INCIDENT_BOOK, tight, null)
  assert.deepEqual(kinds, [['http5xx:opened'], [], [], ['http5xx:recovered']])
})

const single = readIncidentPolicy({ maxIncidents: 1, maxIncidentsPerScope: 1 })
const scopeC = { orgId: 'org_c', service: 'example-api', environment: 'production' }
const breachIn = (start: number, end: number, target: typeof scopeA, signal = 'http5xx') =>
  window(start, end, [scope({ invocations: 100, [signal]: 10 }, { scope: target })])
const healthyIn = (start: number, end: number, target: typeof scopeA) =>
  window(start, end, [scope({ invocations: 100 }, { scope: target })])

test('a recovered incident frees its slot for a new breach', () => {
  const { kinds } = run(
    [failing(0, 5), healthy(5, 35), healthy(35, 65), breachIn(65, 70, scopeB)],
    EMPTY_INCIDENT_BOOK,
    single,
  )
  assert.deepEqual(kinds, [['http5xx:opened'], ['http5xx:recovered'], [], ['http5xx:opened']])
})

test('a recurrence at capacity is refused, reported, and reopens once capacity returns', () => {
  const both = (start: number, end: number) =>
    window(start, end, [scope({ invocations: 100, http5xx: 10, failures: 10 })])
  const { book, kinds, steps } = run(
    [
      failing(0, 10),
      healthy(10, 40),
      breachIn(40, 50, scopeA, 'failures'),
      both(50, 60),
      healthy(60, 90),
      failing(90, 95),
    ],
    EMPTY_INCIDENT_BOOK,
    single,
  )
  assert.deepEqual(kinds, [
    ['http5xx:opened'],
    ['http5xx:recovered'],
    ['failures:opened'],
    ['failures:continued'],
    ['failures:recovered'],
    ['http5xx:reopened'],
  ])
  assert.deepEqual(steps[3].report.overflow, [
    {
      scope: scopeA,
      droppedIncidents: 0,
      droppedReopenings: 1,
      droppedOccurrences: 0,
      limits: ['maxIncidents', 'maxIncidentsPerScope'],
    },
  ])
  assert.deepEqual(steps[3].report.capacity.scopes, [{ scope: scopeA, open: 1, retained: 2 }])
  assert.deepEqual(steps[4].report.capacity.scopes, [{ scope: scopeA, open: 0, retained: 2 }])
  assert.deepEqual(run([failing(0, 10)], book, single).kinds, [[]])
})

test('retained incidents bound the book; a full book refuses openings until windows expire', () => {
  const tiny = readIncidentPolicy({
    maxIncidents: 1,
    maxIncidentsPerScope: 1,
    maxRetainedIncidents: 2,
    maxRetainedPerScope: 1,
  })
  const { book, steps } = run(
    [
      failing(0, 10),
      healthy(10, 40),
      breachIn(40, 50, scopeB),
      healthyIn(50, 80, scopeB),
      breachIn(80, 90, scopeC),
      breachIn(80, 90, scopeA, 'failures'),
    ],
    EMPTY_INCIDENT_BOOK,
    tiny,
  )
  assert.equal(book.incidents.length, 2)
  assert.deepEqual(
    steps.slice(4).map((step) => step.report.overflow.map((o) => [o.scope.orgId, o.limits])),
    [
      [['org_c', ['maxRetainedIncidents']]],
      [['org_a', ['maxRetainedIncidents', 'maxRetainedPerScope']]],
    ],
  )
  assert.deepEqual(steps[5].report.capacity, {
    open: 0,
    retained: 2,
    limits: {
      maxIncidents: 1,
      maxIncidentsPerScope: 1,
      maxRetainedIncidents: 2,
      maxRetainedPerScope: 1,
    },
    scopes: [
      { scope: scopeA, open: 0, retained: 1 },
      { scope: scopeB, open: 0, retained: 1 },
    ],
  })
  assert.deepEqual(run([failing(0, 10)], book, tiny).kinds, [[]])
  // Once the first incident's breach can no longer be replayed, its place is free again.
  const later = run([breachIn(1440, 1450, scopeC)], book, tiny, at(1450))
  assert.deepEqual(later.kinds, [['http5xx:opened']])
  assert.deepEqual(
    later.book.incidents.map((incident) => incident.scope.orgId),
    ['org_b', 'org_c'],
  )
})

test('a resolved incident keeps its counted occurrences until they can no longer be replayed', () => {
  const scopes = [scope({ invocations: 10 })]
  const first = run(
    [window(0, 5, scopes, [occurrence(1), occurrence(2)]), window(5, 35, scopes, [occurrence(25)])],
    EMPTY_INCIDENT_BOOK,
    hourLate,
    at(35),
  )
  assert.deepEqual(first.kinds, [['exception:opened'], ['exception:recovered']])
  const delayed = run(
    [window(20, 40, scopes, [occurrence(25), occurrence(37)])],
    first.book,
    hourLate,
    at(65),
  )
  assert.deepEqual(delayed.kinds, [['exception:reopened']])
  assert.equal(delayed.book.incidents.length, 1)
  assert.equal(delayed.book.incidents[0].exceptions?.count, 4)
})

/** Applies each window when it ends, as a regular poller would. */
function live(windows: MeasuredWindow[], book: IncidentBook = EMPTY_INCIDENT_BOOK) {
  return run(windows, book, policy, null)
}
const measured = [scope({ invocations: 10 })]
const polls = (
  from: number,
  count: number,
  items = (_start: number) => [] as ExceptionOccurrence[],
) =>
  Array.from({ length: count }, (_, i) =>
    window(from + 4 * i, from + 4 * (i + 1), measured, items(from + 4 * i)),
  )
/** A step at `minute` that touches only another scope, to observe the book at that time. */
const observe = (book: IncidentBook, minute: number) =>
  advanceIncidents(book, healthyIn(minute - 4, minute, scopeB), policy, at(minute))

test('a replay below a floor raised by the window limit never notifies or counts twice', () => {
  const { book } = live([window(0, 4, measured, [occurrence(2), occurrence(3)]), ...polls(4, 288)])
  assert.equal(book.incidents[0].status, 'resolved')
  assert.equal(book.incidents[0].floor, at(4))
  assert.equal(book.incidents[0].replayUntil, at(4))
  const replay = advanceIncidents(
    book,
    window(1, 5, measured, [occurrence(2), occurrence(3)]),
    policy,
    at(1156),
  )
  assert.deepEqual(replay.transitions, [])
  assert.equal(replay.book.incidents.length, 1)
  assert.equal(replay.book.incidents[0].exceptions?.count, 2)
  // A real recurrence after the truncation still reopens the same incident.
  const recurrence = live(
    [window(1156, 1160, measured, [occurrence(1157), occurrence(1158)])],
    book,
  )
  assert.deepEqual(recurrence.kinds, [['exception:reopened']])
})

test('evidence leaves the book exactly at the horizon; a breach starting there opens', () => {
  const { book } = live([window(0, 4, measured, [occurrence(2), occurrence(3)]), ...polls(4, 288)])
  assert.equal(observe(book, 1443).book.incidents.length, 1)
  const expired = observe(book, 1444)
  assert.deepEqual(expired.book.incidents, [])
  assert.equal(expired.report.capacity.retained, 0)
  const breach = (start: number) =>
    advanceIncidents(
      book,
      window(start, start + 6, measured, [occurrence(start + 1), occurrence(start + 2)]),
      policy,
      at(1444),
    )
  assert.equal(breach(3).report.stale, true)
  const fresh = breach(4)
  assert.deepEqual(
    fresh.transitions.map((t) => [t.kind, t.incidentId]),
    [['opened', `${book.incidents[0].key}@${at(4)}`]],
  )
  assert.equal(fresh.book.incidents[0].exceptions?.count, 2)
})

test('healthy polls alone never keep a resolved incident in the book', () => {
  const { book, steps } = live([
    failing(0, 10),
    ...Array.from({ length: 400 }, (_, i) => healthy(10 + 4 * i, 14 + 4 * i)),
  ])
  assert.equal(steps[1 + 358].book.incidents.length, 1) // now = minute 1446, horizon 6
  assert.equal(steps[1 + 359].book.incidents.length, 0) // now = minute 1450, horizon 10
  assert.deepEqual(book.incidents, [])
})

test('occurrences below the threshold keep a resolved incident until they expire', () => {
  const { book, kinds } = live([
    window(0, 4, measured, [occurrence(2), occurrence(3)]),
    ...polls(4, 10, (start) => [occurrence(start + 1)]),
  ])
  assert.ok(kinds.flat().includes('exception:recovered'))
  assert.equal(book.incidents[0].replayUntil, at(44))
  assert.equal(observe(book, 44 + 1439).book.incidents.length, 1)
  assert.equal(observe(book, 44 + 1440).book.incidents.length, 0)
})
