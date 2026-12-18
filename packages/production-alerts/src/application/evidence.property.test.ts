import { describe, expect, it } from 'vitest'
import {
  at,
  config,
  createDb,
  exception,
  FP,
  loss,
  metric,
  ORG_A,
  ORG_B,
  points,
  slack,
  tick,
} from './application.fixture'
import type { AlertsD1Database } from './telemetry'

/**
 * Properties of the path from stored telemetry to Slack decisions, over generated windows:
 * removing or rejecting points never erases a release already seen, an incompletely measured
 * window is never quiet, and incomplete evidence alone never restores monitoring. Seeded, so
 * every run checks the same cases.
 */

const A = '1.0.0'
const B = '1.1.0'
const C = '1.2.0'
const D = '1.3.0'
const A_TO_C = `\`${A}\` → \`${C}\``
const REGRESSIONS = config({ regression: {} })
const SATURABLE = config({
  incidents: {
    maxIncidents: 2,
    maxIncidentsPerScope: 1,
    maxRetainedIncidents: 4,
    maxRetainedPerScope: 2,
  },
})

type Write = (db: AlertsD1Database, end: number) => Promise<unknown>

/** Deterministic generator (mulberry32). */
function random(seed: number) {
  let state = seed
  const next = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  /** A non-empty random subset, in random order. */
  const some = <T>(items: readonly T[]): T[] => {
    const picked = items.filter(() => next() < 0.5)
    if (picked.length === 0) picked.push(items[Math.floor(next() * items.length)]!)
    return picked.sort(() => next() - 0.5)
  }
  return { next, some }
}

const all =
  (writes: readonly Write[]): Write =>
  async (db, end) => {
    for (const write of writes) await write(db, end)
  }
const healthy =
  (release: string): Write =>
  (db, end) =>
    points(db, ORG_A, end, { invocations: 1000, release })
const failing =
  (release: string): Write =>
  (db, end) =>
    points(db, ORG_A, end, { invocations: 1000, http5xx: 50, release })

/**
 * Pieces of evidence that B served; a gauge counter is stored but rejected by the evaluator, and
 * a receiver loss marker stands for B points the receiver rejected.
 */
const B_SIGNALS: readonly Write[] = [
  (db, end) => loss(db, ORG_A, end),
  (db, end) => metric(db, ORG_A, 'invocations', end, 500, B, true),
  (db, end) => metric(db, ORG_A, 'http_5xx', end, 20, B, true),
  (db, end) => metric(db, ORG_A, 'failures', end, 5, B, true),
  (db, end) => metric(db, ORG_A, 'invocations', end, 500, B, false),
  (db, end) => metric(db, ORG_A, 'http_5xx', end, 20, B, false),
]
const B_CONTEXT: readonly Write[] = [
  (db, end) => metric(db, ORG_A, 'coverage', end, 1, B, false),
  (db, end) => metric(db, ORG_A, 'coverage', end, 2, B, false),
  (db, end) => metric(db, ORG_A, 'wall_ms', end, 40, B, false),
]
const NEIGHBOURS: readonly Write[] = [healthy(A), healthy(C), async () => {}]

/** Ways a window without traffic can be incompletely measured. */
const QUIET_GAPS: readonly Write[] = [
  (db, end) => loss(db, ORG_A, end - 1, end - 1, { metric: 'cloudflare.worker.coverage' }),
  (db, end) => metric(db, ORG_A, 'coverage', end, 2, A, false),
  (db, end) => metric(db, ORG_A, 'invocations', end, 0, A, false),
  (db, end) => metric(db, ORG_A, 'coverage', end, 1, D, false),
  (db, end) => metric(db, ORG_A, 'invocations', end, 7, A, true),
  (db, end) => metric(db, ORG_A, 'http_5xx', end, 0, D, true),
]

/** Ways a window with traffic can be incompletely measured. */
const TRAFFIC_GAPS: readonly Write[] = [
  (db, end) => loss(db, ORG_A, end - 2 * 60_000),
  (db, end) => exception(db, ORG_A, end - 60_000, FP[2]!, 'preview build'),
  (db, end) => metric(db, ORG_A, 'coverage', end, 2, A, false),
  (db, end) => metric(db, ORG_A, 'invocations', end, 10, A, false),
  (db, end) => metric(db, ORG_A, 'coverage', end, 1, D, false),
  (db, end) => points(db, ORG_A, end, { invocations: Number.MAX_SAFE_INTEGER, release: D }),
]

/** Runs the sequence, one tick per window; returns the regressions posted. */
async function regressions(sequence: readonly Write[]) {
  const db = createDb()
  const s = slack()
  for (const [index, write] of sequence.entries()) {
    await write(db, at(index + 1))
    await tick(db, at(index + 1), s.fetch, { config: REGRESSIONS })
  }
  return s.texts.filter((text) => text.includes('📉'))
}

const repeat = (write: Write, count: number) => Array.from({ length: count }, () => write)
const WINDOW = 5 * 60_000
const METRIC_WALL = 'cloudflare.worker.wall_ms'

describe('scheduled application alerts: evidence properties', () => {
  // Draw at collection so filtering by test name preserves the seed sequence.
  const { next, some } = random(844)
  for (let trial = 1; trial <= 24; trial++) {
    const neighbour = NEIGHBOURS[Math.floor(next() * NEIGHBOURS.length)]!
    const between = all([...some(B_SIGNALS), ...B_CONTEXT.filter(() => next() < 0.5), neighbour])
    // B shows up right after A, or after healthy C windows that leave A to C unsettled; any
    // window after B fails, A ones included, so A to C can only be reported from A windows
    // older than B. With a plain window instead, the same sequence reports A to C.
    const early = next() < 0.5 ? 0 : 1 + Math.floor(next() * 6)
    const late = early === 0 ? Math.floor(next() * 3) : 0
    const sequence = (middle: Write) => [
      ...repeat(healthy(A), 12),
      ...repeat(healthy(C), early),
      middle,
      ...repeat(failing(A), late),
      ...repeat(failing(C), 12 - early),
    ]
    it(`never compares across a release still seen after points are removed or rejected (trial ${trial}/24)`, async () => {
      expect((await regressions(sequence(between))).filter((t) => t.includes(A_TO_C))).toEqual([])
      if (late === 0) {
        const control = await regressions(sequence(healthy(early === 0 ? A : C)))
        expect(control.filter((text) => text.includes(A_TO_C))).toHaveLength(1)
      }
    })
  }

  it('lets only a loss marker of the target, or of its whole Organization, block a comparison', async () => {
    const sequence = (middle: Write) => [
      ...repeat(healthy(A), 12),
      middle,
      ...repeat(failing(C), 12),
    ]
    const marked = (write: Write): Write => all([healthy(A), write])
    const unrelated: readonly Write[] = [
      (db, end) => loss(db, ORG_B, end),
      (db, end) => loss(db, ORG_B, end, end, null),
      (db, end) => loss(db, ORG_A, end, end, { service: 'comptoir-api' }),
      (db, end) => loss(db, ORG_A, end, end, { environment: 'production' }),
      (db, end) => loss(db, ORG_A, end, end, { metric: 'app.queue.depth' }),
    ]
    for (const write of unrelated) {
      const texts = await regressions(sequence(marked(write)))
      expect(texts.filter((text) => text.includes(A_TO_C))).toHaveLength(1)
    }
    const blocking: readonly Write[] = [
      (db, end) => loss(db, ORG_A, end),
      (db, end) => loss(db, ORG_A, end - WINDOW + 1),
      (db, end) => loss(db, ORG_A, end - 3 * WINDOW, end + 3 * WINDOW, { metric: METRIC_WALL }),
      (db, end) => loss(db, ORG_A, end, end, null),
    ]
    for (const write of blocking) {
      expect(await regressions(sequence(marked(write)))).toEqual([])
    }
  })

  it('reads a window without traffic as quiet only when fully measured', async () => {
    const { next, some } = random(4844)
    for (let trial = 0; trial < 24; trial++) {
      const counters = next() < 0.5
      const coverage = [undefined, 0, 0.5][Math.floor(next() * 3)]
      const quiet: Write = async (db, end) => {
        if (coverage !== 0) await metric(db, ORG_A, 'coverage', end, coverage ?? 1, A, false)
        await metric(db, ORG_A, 'invocations', end, 0, A, true)
        if (!counters) return
        await metric(db, ORG_A, 'http_5xx', end, 0, A, true)
        await metric(db, ORG_A, 'failures', end, 0, A, true)
      }
      // The first trials try every gap alone, then generated combinations.
      const single = QUIET_GAPS[trial]
      const gaps = coverage === undefined ? (single ? [single] : some(QUIET_GAPS)) : []
      const texts = await regressions([
        ...repeat(healthy(A), 12),
        all([quiet, ...gaps]),
        ...repeat(failing(C), 12),
      ])
      // Measured quiet, with or without error counters, is compared; anything less never is.
      expect(texts).toHaveLength(coverage === undefined && gaps.length === 0 ? 1 : 0)
    }
    for (const counters of [true, false]) {
      const quiet: Write = async (db, end) => {
        await metric(db, ORG_A, 'coverage', end, 1, A, false)
        await metric(db, ORG_A, 'invocations', end, 0, A, true)
        if (counters) await metric(db, ORG_A, 'http_5xx', end, 0, A, true)
      }
      const texts = await regressions([...repeat(healthy(A), 12), quiet, ...repeat(failing(C), 12)])
      expect(texts.filter((text) => text.includes(A_TO_C))).toHaveLength(1)
    }
  })

  it('never restores monitoring on incomplete evidence alone', async () => {
    const { some } = random(48440)
    // Every gap alone, then generated combinations.
    const cases: (readonly Write[])[] = [[], ...TRAFFIC_GAPS.map((gap) => [gap])]
    for (let trial = 0; trial < 4; trial++) cases.push(some(TRAFFIC_GAPS))
    for (const gaps of cases) {
      const db = createDb()
      const s = slack()
      await points(db, ORG_A, at(1))
      await points(db, ORG_B, at(1))
      for (const fingerprint of FP.slice(0, 2)) {
        await exception(db, ORG_A, at(1) - 4 * 60_000, fingerprint)
        await exception(db, ORG_A, at(1) - 3 * 60_000, fingerprint)
      }
      await tick(db, at(1), s.fetch, { config: SATURABLE })
      for (let index = 2; index <= 30; index++) {
        await points(db, ORG_A, at(index))
        await points(db, ORG_B, at(index))
        await all(gaps)(db, at(index))
        await tick(db, at(index), s.fetch, { config: SATURABLE })
      }
      const restored = s.texts.filter((text) => text.startsWith('✅ Monitoring rétabli'))
      expect(restored).toHaveLength(gaps.length === 0 ? 1 : 0)
    }
  })
})
