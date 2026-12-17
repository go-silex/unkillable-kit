/// <reference types="node" />
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  compareReleases,
  DEFAULT_REGRESSION_THRESHOLDS,
  MAX_RELEASE_SAMPLES,
  type ReleaseComparison,
  type ReleaseComparisonInput,
  type ReleaseInvalidReason,
  type ReleaseSample,
  regressionThresholds,
} from './index'

const MINUTE = 60_000
const BUCKET = 10 * MINUTE
const scope = { orgId: 'org-fixture-1', service: 'example-api', environment: 'production' }
const deployments = [
  {
    from: 'v1.0.0',
    to: 'v1.1.0',
    startedAt: '2026-03-10T12:00:00Z',
    completedAt: '2026-03-10T12:10:00Z',
  },
  // Rollback to the previous release.
  {
    from: 'v1.1.0',
    to: 'v1.0.0',
    startedAt: '2026-03-10T14:00:00Z',
    completedAt: '2026-03-10T14:05:00Z',
  },
]
const baseline = { release: 'v1.0.0', start: '2026-03-10T10:00:00Z', end: '2026-03-10T12:00:00Z' }
const candidate = { release: 'v1.1.0', start: '2026-03-10T12:10:00Z', end: '2026-03-10T14:00:00Z' }

type Point = Partial<Pick<ReleaseSample, 'http5xx' | 'failures' | 'wallMs' | 'coverage'>> & {
  invocations?: number
  releases?: readonly string[]
}

/** Synthetic ten-minute buckets covering `[start, end)`; `point` shapes each bucket. */
function series(
  window: { start: string; end: string },
  point: (index: number) => Point = () => ({}),
): ReleaseSample[] {
  const start = Date.parse(window.start)
  const count = (Date.parse(window.end) - start) / BUCKET
  return Array.from({ length: count }, (_, index) => ({
    ...scope,
    start: new Date(start + index * BUCKET).toISOString(),
    end: new Date(start + (index + 1) * BUCKET).toISOString(),
    invocations: 1_000,
    http5xx: 2,
    failures: 3,
    wallMs: 120,
    coverage: 1,
    ...point(index),
  }))
}

function compare(overrides: Partial<ReleaseComparisonInput> = {}) {
  return compareReleases({
    scope,
    baseline,
    candidate,
    deployments,
    samples: [...series(baseline), ...series(candidate)],
    ...overrides,
  })
}

function measured(result: ReleaseComparison) {
  assert.notEqual(result.status, 'invalid')
  if (result.status === 'invalid') throw new Error('unreachable')
  return Object.fromEntries(result.measurements.map((item) => [item.measurement, item]))
}

describe('compareReleases', () => {
  test('a stable release with enough evidence is clean', () => {
    const result = compare()
    assert.equal(result.status, 'clean')
    assert.deepEqual(result.status === 'clean' && result.regressed, [])
    const http = measured(result).http5xxRate
    assert.equal(http.outcome, 'stable')
    assert.deepEqual(http.baseline, { invocations: 12_000, coverage: 1, value: 0.002 })
    assert.deepEqual(http.candidate, { invocations: 11_000, coverage: 1, value: 0.002 })
  })

  test('reports the affected measurement, releases, sample sizes and before/after values', () => {
    const samples = [...series(baseline), ...series(candidate, () => ({ http5xx: 40 }))]
    const result = compare({ samples })
    assert.equal(result.status, 'regression')
    if (result.status !== 'regression') return
    assert.deepEqual(result.regressed, ['http5xxRate'])
    assert.deepEqual(result.releases, { baseline: 'v1.0.0', candidate: 'v1.1.0' })
    assert.deepEqual(result.scope, scope)
    assert.deepEqual(result.windows, {
      baseline: { start: baseline.start, end: baseline.end },
      candidate: { start: candidate.start, end: candidate.end },
    })
    const http = measured(result).http5xxRate
    assert.equal(http.outcome, 'regressed')
    assert.equal(http.baseline.invocations, 12_000)
    assert.equal(http.candidate.invocations, 11_000)
    assert.equal(http.baseline.value, 0.002)
    assert.equal(http.candidate.value, 0.04)
    assert.ok(http.change && Math.abs(http.change.absolute - 0.038) < 1e-12)
    assert.ok(http.change && Math.abs((http.change.relative ?? 0) - 19) < 1e-9)
  })

  test('HTTP 5xx and failed executions are judged independently', () => {
    // Failures rise while 5xx stay flat: a failed execution need not return 5xx.
    const failures = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ failures: 50 }))],
    })
    assert.deepEqual(failures.status === 'regression' && failures.regressed, ['failureRate'])
    assert.equal(measured(failures).http5xxRate.outcome, 'stable')
    // 5xx rise while failures stay flat: 5xx are never added to failures.
    const http = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ http5xx: 50 }))],
    })
    assert.deepEqual(http.status === 'regression' && http.regressed, ['http5xxRate'])
    assert.equal(measured(http).failureRate.candidate.value, 0.003)
  })

  test('weights rates and latency by volume when traffic is unequal', () => {
    // Quiet buckets have alarming ratios but little traffic; a mean of bucket rates would flag them.
    const quietThenBusy = (index: number): Point =>
      index % 2 === 0
        ? { invocations: 20, http5xx: 4, failures: 0, wallMs: 2_000 }
        : { invocations: 2_000, http5xx: 2, failures: 6, wallMs: 100 }
    const result = compare({ samples: [...series(baseline), ...series(candidate, quietThenBusy)] })
    const { http5xxRate, meanWallMs } = measured(result)
    // 6 buckets each way: (6 × 4 + 5 × 2) / (6 × 20 + 5 × 2000).
    assert.equal(http5xxRate.candidate.invocations, 10_120)
    assert.ok(Math.abs((http5xxRate.candidate.value ?? 0) - 34 / 10_120) < 1e-12)
    assert.equal(http5xxRate.outcome, 'stable')
    assert.ok(Math.abs((meanWallMs.candidate.value ?? 0) - 1_240_000 / 10_120) < 1e-9)
    assert.equal(meanWallMs.outcome, 'stable')
  })

  test('detects a latency regression only past both absolute and relative thresholds', () => {
    const slow = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ wallMs: 260 }))],
    })
    assert.deepEqual(slow.status === 'regression' && slow.regressed, ['meanWallMs'])
    // +140 ms on a 2 s baseline is only +7%: below the relative threshold.
    const heavy = compare({
      samples: [
        ...series(baseline, () => ({ wallMs: 2_000 })),
        ...series(candidate, () => ({ wallMs: 2_140 })),
      ],
    })
    assert.equal(heavy.status, 'clean')
  })

  test('a zero baseline regresses on the absolute threshold with no relative change', () => {
    const result = compare({
      samples: [
        ...series(baseline, () => ({ http5xx: 0 })),
        ...series(candidate, () => ({ http5xx: 20 })),
      ],
    })
    const http = measured(result).http5xxRate
    assert.equal(http.outcome, 'regressed')
    assert.deepEqual(http.change, { absolute: 0.02, relative: null })
    const flat = measured(
      compare({
        samples: [
          ...series(baseline, () => ({ http5xx: 0 })),
          ...series(candidate, () => ({ http5xx: 0 })),
        ],
      }),
    ).http5xxRate
    assert.equal(flat.outcome, 'stable')
    assert.deepEqual(flat.change, { absolute: 0, relative: null })
  })

  test('a change equal to both thresholds regresses', () => {
    // 2% → 3% is exactly +1 point and +50%; 400 → 500 ms is exactly +100 ms and +25%.
    const result = compare({
      samples: [
        ...series(baseline, () => ({ http5xx: 20, failures: 20, wallMs: 400 })),
        ...series(candidate, () => ({ http5xx: 30, failures: 30, wallMs: 500 })),
      ],
    })
    assert.deepEqual(result.status === 'regression' && result.regressed, [
      'http5xxRate',
      'failureRate',
      'meanWallMs',
    ])
  })

  test('an exact latency threshold holds however many buckets are summed', () => {
    // 128 buckets per window; the candidate mean is exactly 500 ms (+100 ms, +25%).
    const pattern = [500.2, 500.2, 499.6]
    const wide = (window: { start: string; end: string }, wallMs: (index: number) => number) =>
      Array.from({ length: 128 }, (_, index) => ({
        ...scope,
        start: new Date(Date.parse(window.start) + index * MINUTE).toISOString(),
        end: new Date(Date.parse(window.start) + (index + 1) * MINUTE).toISOString(),
        invocations: 512,
        http5xx: 0,
        failures: 0,
        wallMs: wallMs(index),
        coverage: 1,
        releases: [window === wideBaseline ? 'v1.0.0' : 'v1.1.0'],
      }))
    const wideBaseline = { start: '2026-03-10T09:00:00Z', end: '2026-03-10T11:08:00Z' }
    const wideCandidate = { start: '2026-03-10T12:10:00Z', end: '2026-03-10T14:18:00Z' }
    const input = (candidateMs: (index: number) => number) =>
      compareReleases({
        scope,
        baseline: { ...wideBaseline, release: 'v1.0.0' },
        candidate: { ...wideCandidate, release: 'v1.1.0' },
        samples: [...wide(wideBaseline, () => 400), ...wide(wideCandidate, candidateMs)],
      })
    const exact = input((index) => (index < 68 ? 500 : pattern[(index - 68) % 3]))
    assert.equal(measured(exact).meanWallMs.outcome, 'regressed')
    // One bucket 0.1 ms faster puts the mean just under +100 ms.
    const under = input((index) =>
      index === 0 ? 499.9 : index < 68 ? 500 : pattern[(index - 68) % 3],
    )
    assert.equal(measured(under).meanWallMs.outcome, 'stable')
  })

  test('a change just below the absolute threshold does not regress or improve', () => {
    // 100/10,002 → 200/10,001 per bucket rises by 0.0099999998: under +1 point, over +50%.
    const lower = (): Point => ({ invocations: 10_002, http5xx: 100 })
    const higher = (): Point => ({ invocations: 10_001, http5xx: 200 })
    const rising = compare({ samples: [...series(baseline, lower), ...series(candidate, higher)] })
    assert.equal(rising.status, 'clean')
    assert.equal(measured(rising).http5xxRate.outcome, 'stable')
    const falling = compareReleases({
      scope,
      deployments,
      baseline: { ...candidate, release: 'v1.1.0' },
      candidate: { release: 'v1.0.0', start: '2026-03-10T14:10:00Z', end: '2026-03-10T16:10:00Z' },
      samples: [
        ...series(candidate, higher),
        ...series({ start: '2026-03-10T14:10:00Z', end: '2026-03-10T16:10:00Z' }, lower),
      ],
    })
    assert.equal(measured(falling).http5xxRate.outcome, 'stable')
  })

  test('a rollback compares the rolled-back release with the restored one', () => {
    const rolledBack = { release: 'v1.1.0', start: candidate.start, end: candidate.end }
    const restored = {
      release: 'v1.0.0',
      start: '2026-03-10T14:10:00Z',
      end: '2026-03-10T16:10:00Z',
    }
    const samples = [
      ...series(rolledBack, () => ({ http5xx: 40 })),
      ...series(restored, () => ({ http5xx: 2 })),
    ]
    const result = compareReleases({
      scope,
      deployments,
      baseline: rolledBack,
      candidate: restored,
      samples,
    })
    assert.equal(result.status, 'clean')
    assert.equal(measured(result).http5xxRate.outcome, 'improved')
    // The same recovery on thin traffic is not a clean recovery.
    const thin = compareReleases({
      scope,
      deployments,
      baseline: rolledBack,
      candidate: restored,
      samples: [
        ...series(rolledBack, () => ({ http5xx: 40 })),
        ...series(restored, () => ({ invocations: 30, http5xx: 0, failures: 0 })),
      ],
    })
    assert.equal(thin.status, 'inconclusive')
    assert.equal(measured(thin).http5xxRate.insufficient, 'volume')
    // A window reaching past the rollback mixes both releases.
    const spanning = compareReleases({
      scope,
      deployments,
      baseline,
      candidate: { ...candidate, end: '2026-03-10T14:30:00Z' },
      samples: [...series(baseline), ...series({ ...candidate, end: '2026-03-10T14:30:00Z' })],
    })
    assert.deepEqual(spanning, { status: 'invalid', reason: 'window-outside-release' })
  })

  test('sparse traffic is never a positive or a clean result', () => {
    const result = compare({
      samples: [
        ...series(baseline, () => ({ invocations: 20, http5xx: 0, failures: 0 })),
        ...series(candidate, () => ({ invocations: 20, http5xx: 10, failures: 0 })),
      ],
    })
    assert.equal(result.status, 'inconclusive')
    assert.equal(measured(result).http5xxRate.outcome, 'insufficient')
    assert.equal(measured(result).http5xxRate.change, null)
  })

  test('missing buckets, partial coverage and uncollected measurements are not zero', () => {
    // Half the candidate buckets are missing.
    const gaps = compare({
      samples: [
        ...series(baseline),
        ...series(candidate, () => ({ http5xx: 40 })).filter((_, index) => index % 2 === 0),
      ],
    })
    assert.equal(gaps.status, 'inconclusive')
    assert.equal(measured(gaps).http5xxRate.insufficient, 'coverage')
    // Sampled telemetry below the coverage threshold.
    const sampled = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ coverage: 0.5, http5xx: 40 }))],
    })
    assert.equal(sampled.status, 'inconclusive')
    // 5xx not collected after the release: no 5xx verdict and no clean result.
    const uncollected = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ http5xx: null }))],
    })
    assert.equal(uncollected.status, 'inconclusive')
    const http = measured(uncollected).http5xxRate
    assert.equal(http.candidate.coverage, 0)
    assert.equal(http.candidate.value, null)
    // Quiet buckets with no invocations are covered, not missing.
    const quiet = compare({
      samples: [
        ...series(baseline),
        ...series(candidate, (index) =>
          index === 0 ? { invocations: 0, http5xx: 0, failures: 0, wallMs: null } : {},
        ),
      ],
    })
    assert.equal(quiet.status, 'clean')
  })

  test('another measurement can regress while one lacks evidence', () => {
    const result = compare({
      samples: [...series(baseline), ...series(candidate, () => ({ failures: null, wallMs: 400 }))],
    })
    assert.equal(result.status, 'regression')
    assert.equal(measured(result).failureRate.outcome, 'insufficient')
  })

  test('accepts versioned aggregates without a deployment record', () => {
    const tagged = (release: string) => () => ({ releases: [release] })
    const samples = [
      ...series(baseline, tagged('v1.0.0')),
      ...series(candidate, () => ({ releases: ['v1.1.0'], http5xx: 40 })),
    ]
    const result = compare({ deployments: undefined, samples })
    // A fully observed quiet bucket carries no release and keeps the attribution.
    const quiet = [
      ...samples,
      ...series({ start: '2026-03-10T14:00:00Z', end: '2026-03-10T14:10:00Z' }, () => ({
        invocations: 0,
        http5xx: 0,
        failures: 0,
        wallMs: null,
        releases: [],
      })),
    ]
    assert.equal(
      compare({
        deployments: undefined,
        candidate: { ...candidate, end: '2026-03-10T14:10:00Z' },
        samples: quiet,
      }).status,
      'regression',
    )
    assert.equal(result.status, 'regression')
    // Unversioned aggregates need a server-recorded deployment boundary.
    assert.deepEqual(compare({ deployments: undefined }), {
      status: 'invalid',
      reason: 'unidentified-release',
    })
    const mixed = [
      ...series(baseline, tagged('v1.0.0')),
      ...series(candidate, (index) => ({ releases: index ? ['v1.1.0'] : ['v1.0.0', 'v1.1.0'] })),
    ]
    assert.deepEqual(compare({ deployments: undefined, samples: mixed }), {
      status: 'invalid',
      reason: 'mixed-version',
    })
  })

  test.each([
    [
      'overlapping windows',
      { candidate: { ...candidate, start: '2026-03-10T11:50:00Z' } },
      'overlapping-windows',
    ],
    [
      'a candidate before its baseline',
      { baseline: candidate, candidate: baseline },
      'overlapping-windows',
    ],
    ['identical releases', { candidate: { ...candidate, release: 'v1.0.0' } }, 'same-release'],
    [
      'a window during the rollout',
      { candidate: { ...candidate, start: '2026-03-10T12:00:00Z' } },
      'window-outside-release',
    ],
    [
      'windows with no recorded transition between them',
      {
        baseline: { ...baseline, end: '2026-03-10T11:00:00Z' },
        candidate: { ...candidate, start: '2026-03-10T11:00:00Z', end: '2026-03-10T12:00:00Z' },
      },
      'unidentified-release',
    ],
    [
      'a release the deployment record contradicts',
      { candidate: { ...candidate, release: 'v2.0.0' } },
      'release-mismatch',
    ],
    [
      'overlapping rollouts',
      {
        deployments: [
          ...deployments,
          {
            from: 'v1.0.0',
            to: 'v1.2.0',
            startedAt: '2026-03-10T14:02:00Z',
            completedAt: '2026-03-10T14:20:00Z',
          },
        ],
      },
      'contradictory-deployments',
    ],
    [
      'a broken transition chain',
      {
        deployments: [
          ...deployments,
          {
            from: 'v1.1.0',
            to: 'v1.2.0',
            startedAt: '2026-03-10T16:00:00Z',
            completedAt: '2026-03-10T16:05:00Z',
          },
        ],
      },
      'contradictory-deployments',
    ],
    [
      'a malformed instant',
      { baseline: { ...baseline, end: '2026-03-10 12:00' } },
      'invalid-window',
    ],
    [
      'an impossible calendar date',
      { baseline: { ...baseline, start: '2026-02-30T10:00:00Z' } },
      'invalid-window',
    ],
    ['an empty window', { baseline: { ...baseline, end: baseline.start } }, 'invalid-window'],
    [
      'a free-text release',
      { candidate: { ...candidate, release: 'v1 with spaces' } },
      'invalid-identifier',
    ],
  ] as [string, Partial<ReleaseComparisonInput>, ReleaseInvalidReason][])(
    'rejects %s',
    (_, overrides, reason) => {
      assert.deepEqual(compare(overrides), {
        status: 'invalid',
        reason,
      })
    },
  )

  test('rejects a comparison across an intermediate release', () => {
    const skipped = [
      {
        from: 'v1.0.0',
        to: 'v1.0.5',
        startedAt: '2026-03-10T12:00:00Z',
        completedAt: '2026-03-10T12:05:00Z',
      },
      {
        from: 'v1.0.5',
        to: 'v1.1.0',
        startedAt: '2026-03-10T12:06:00Z',
        completedAt: '2026-03-10T12:10:00Z',
      },
    ]
    assert.deepEqual(compare({ deployments: skipped }), {
      status: 'invalid',
      reason: 'non-adjacent-releases',
    })
  })

  test('rejects contradictory, overlapping, misplaced or foreign samples', () => {
    const base = series(baseline)
    const after = series(candidate)
    const cases: [ReleaseSample[], string][] = [
      [[...base, { ...after[0], http5xx: 1_001 }, ...after.slice(1)], 'contradictory-sample'],
      [[...base, { ...after[0], invocations: 10.5 }, ...after.slice(1)], 'contradictory-sample'],
      [[...base, { ...after[0], coverage: 0 }, ...after.slice(1)], 'contradictory-sample'],
      [
        [...base, { ...after[0], invocations: 0, wallMs: 50 }, ...after.slice(1)],
        'contradictory-sample',
      ],
      [[...base, ...after, after[3]], 'overlapping-samples'],
      [
        [
          ...base,
          ...after,
          { ...after[0], start: '2026-03-10T11:55:00Z', end: '2026-03-10T12:15:00Z' },
        ],
        'sample-crosses-window',
      ],
      [[...base, ...after, { ...after[0], orgId: 'org-fixture-2' }], 'scope-mismatch'],
      [[...base, ...after, { ...after[0], environment: 'staging' }], 'scope-mismatch'],
      [[...base, { ...after[0], releases: ['v1.0.0'] }, ...after.slice(1)], 'mixed-version'],
      [[...base, { ...after[0], releases: [] }, ...after.slice(1)], 'contradictory-sample'],
    ]
    for (const [samples, reason] of cases)
      assert.deepEqual(compare({ samples }), { status: 'invalid', reason }, reason)
  })

  test('ignores in-scope samples outside both windows', () => {
    const outside = series({ start: '2026-03-09T10:00:00Z', end: '2026-03-09T11:00:00Z' }, () => ({
      http5xx: 900,
    }))
    assert.equal(
      compare({ samples: [...series(baseline), ...series(candidate), ...outside] }).status,
      'clean',
    )
  })

  test('bounds the evidence it accepts', () => {
    const many = series({ start: '2026-01-01T00:00:00Z', end: '2026-01-15T00:00:00Z' })
    assert.ok(many.length > MAX_RELEASE_SAMPLES)
    assert.deepEqual(compare({ samples: many }), { status: 'invalid', reason: 'too-many-samples' })
  })

  test('thresholds are configurable and validated', () => {
    const samples = [...series(baseline), ...series(candidate, () => ({ http5xx: 15 }))]
    // +1.3 points and +650%: regressed by default, not with a 2-point absolute floor.
    assert.equal(compare({ samples }).status, 'regression')
    assert.equal(
      compare({ samples, thresholds: { http5xxRate: { absolute: 0.02 } } }).status,
      'clean',
    )
    assert.equal(compare({ thresholds: { minInvocations: 20_000 } }).status, 'inconclusive')
    assert.deepEqual(regressionThresholds({ meanWallMs: { relative: 0 } }).meanWallMs, {
      absolute: DEFAULT_REGRESSION_THRESHOLDS.meanWallMs.absolute,
      relative: 0,
    })
    for (const thresholds of [
      { minInvocations: 0 },
      { minCoverage: 0 },
      { minCoverage: 1.5 },
      { failureRate: { absolute: 0 } },
      { meanWallMs: { relative: -1 } },
      { http5xxRate: { absolute: Number.NaN } },
    ])
      assert.throws(() => regressionThresholds(thresholds), RangeError)
  })
})
