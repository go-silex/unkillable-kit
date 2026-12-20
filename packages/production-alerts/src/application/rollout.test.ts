import { describe, expect, it } from 'vitest'
import {
  at,
  config,
  createDb,
  loss,
  metric,
  ORG_A,
  ORG_B,
  points,
  slack,
  tick,
} from './application.fixture'
import type { AlertsD1Database, AlertsD1Statement } from './telemetry'

const SETTINGS = config({ regression: {} })
/** Each tick evaluates its newest window only: every older one is regression history. */
const NEWEST_ONLY = config({ regression: {}, maxCatchUpWindows: 1 })
const A = '1.0.0'
const B = '1.1.0'
const C = '1.2.0'

type Window = (db: AlertsD1Database, end: number) => Promise<void>

type WrappedStatement = AlertsD1Statement & { inner: AlertsD1Statement }

/**
 * A binding on which `ingest` commits once, either just before the first batch or while a
 * separate read of stored points is in flight, after reads started next to it.
 */
function ingestDuringPointRead(
  db: AlertsD1Database,
  ingest: () => Promise<void>,
): AlertsD1Database {
  let pending = true
  const land = async () => {
    if (!pending) return
    pending = false
    await ingest()
  }
  const wrap = (sql: string, statement: AlertsD1Statement): WrappedStatement => ({
    inner: statement,
    bind: (...values) => wrap(sql, statement.bind(...values)),
    first: () => statement.first(),
    run: () => statement.run(),
    all: async () => {
      if (sql.includes('FROM otel_metrics\n')) {
        await Promise.resolve()
        await land()
      }
      return statement.all()
    },
  })
  return {
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    batch: async (statements) => {
      await land()
      return db.batch!(statements.map((statement) => (statement as WrappedStatement).inner))
    },
  }
}

const healthy =
  (release: string): Window =>
  (db, end) =>
    points(db, ORG_A, end, { invocations: 1000, release })
const failing =
  (release: string): Window =>
  (db, end) =>
    points(db, ORG_A, end, { invocations: 1000, http5xx: 50, release })
/** Both releases report complete points; `reversed` writes the rows in the other order. */
const mixed =
  (first: string, second: string): Window =>
  async (db, end) => {
    await points(db, ORG_A, end, { invocations: 500, release: first })
    await points(db, ORG_A, end, { invocations: 500, release: second })
  }

/** Writes `count` windows of each kind in order, ticking after each one; returns the regressions. */
async function run(sequence: ReadonlyArray<readonly [Window, number]>) {
  const db = createDb()
  const s = slack()
  let index = 0
  for (const [write, count] of sequence)
    for (let n = 0; n < count; n++) {
      index++
      await write(db, at(index))
      await tick(db, at(index), s.fetch, { config: SETTINGS })
    }
  return s.texts.filter((text) => text.includes('📉'))
}

describe('scheduled application alerts: release transitions', () => {
  it('compares across a rollout spread over several mixed windows, in any row order', async () => {
    for (const overlap of [mixed(A, B), mixed(B, A)]) {
      const regressions = await run([
        [healthy(A), 12],
        [overlap, 2],
        [failing(B), 12],
      ])
      expect(regressions).toHaveLength(1)
      expect(regressions[0]).toContain(`\`${A}\` → \`${B}\``)
    }
  })

  it('never skips a release seen only in partial windows or only through its errors', async () => {
    const partial: Window = async (db, end) => {
      await metric(db, ORG_A, 'invocations', end, 1000, B, true)
      await metric(db, ORG_A, 'coverage', end, 1, B, false)
      await metric(db, ORG_A, 'http_5xx', end, 80, B, true)
    }
    const errorsOnly: Window = async (db, end) => {
      await healthy(A)(db, end)
      await metric(db, ORG_A, 'http_5xx', end, 20, B, true)
    }
    const partialMix: Window = async (db, end) => {
      await healthy(A)(db, end)
      await partial(db, end)
    }
    for (const between of [partial, errorsOnly, partialMix])
      expect(
        await run([
          [healthy(A), 12],
          [between, 2],
          [failing(C), 12],
        ]),
      ).toEqual([])
  })

  it('treats a measured window without traffic as quiet, whatever its label', async () => {
    const quiet: Window = async (db, end) => {
      await metric(db, ORG_A, 'coverage', end, 1, 'preview build', false)
      await metric(db, ORG_A, 'invocations', end, 0, 'preview build', true)
      await metric(db, ORG_A, 'http_5xx', end, 0, 'preview build', true)
      await metric(db, ORG_A, 'failures', end, 0, 'preview build', true)
    }
    // Without traffic, error counters are not needed to call the window measured.
    const idle: Window = async (db, end) => {
      await metric(db, ORG_A, 'coverage', end, 1, A, false)
      await metric(db, ORG_A, 'invocations', end, 0, A, true)
    }
    for (const between of [quiet, idle])
      expect(
        await run([
          [healthy(A), 12],
          [between, 1],
          [failing(C), 12],
        ]),
      ).toHaveLength(1)
  })

  it('never ignores a release seen without its invocations', async () => {
    const coverageOnly =
      (base: Window): Window =>
      async (db, end) => {
        await base(db, end)
        await metric(db, ORG_A, 'coverage', end, 1, B, false)
      }
    const idle: Window = (db, end) => points(db, ORG_A, end, { invocations: 0, release: A })
    for (const between of [coverageOnly(idle), coverageOnly(healthy(A))])
      expect(
        await run([
          [healthy(A), 12],
          [between, 1],
          [failing(C), 12],
        ]),
      ).toEqual([])
  })

  it('never lets a quiet window bridge an unknown one', async () => {
    const quiet: Window = (db, end) => points(db, ORG_A, end, { invocations: 0, release: A })
    const unnamed: Window = (db, end) =>
      points(db, ORG_A, end, { invocations: 1000, release: 'preview build' })
    const conflicting: Window = async (db, end) => {
      await metric(db, ORG_A, 'invocations', end, 1000, B, true)
      await metric(db, ORG_A, 'invocations', end, 0, B, true)
    }
    const missing: Window = async () => {}
    for (const unknown of [conflicting, missing, unnamed]) {
      expect(
        await run([
          [healthy(A), 12],
          [quiet, 1],
          [unknown, 1],
          [failing(C), 12],
        ]),
      ).toEqual([])
      expect(
        await run([
          [healthy(A), 12],
          [unknown, 1],
          [quiet, 1],
          [failing(C), 12],
        ]),
      ).toEqual([])
    }
    expect(
      await run([
        [healthy(A), 12],
        [quiet, 2],
        [failing(C), 12],
      ]),
    ).toHaveLength(1)
  })

  it('never reads a coverage gap without traffic as quiet', async () => {
    const uncovered: Window = async (db, end) => {
      await metric(db, ORG_A, 'invocations', end, 0, A, true)
      await metric(db, ORG_A, 'http_5xx', end, 0, A, true)
      await metric(db, ORG_A, 'failures', end, 0, A, true)
    }
    const unobserved: Window = (db, end) =>
      points(db, ORG_A, end, { invocations: 0, coverage: 0, release: A })
    const borrowed: Window = async (db, end) => {
      await uncovered(db, end)
      await metric(db, ORG_A, 'coverage', end, 1, B, false)
    }
    const halfObserved: Window = (db, end) =>
      points(db, ORG_A, end, { invocations: 0, coverage: 0.5, release: A })
    for (const gap of [uncovered, unobserved, borrowed, halfObserved])
      expect(
        await run([
          [healthy(A), 12],
          [gap, 1],
          [failing(C), 12],
        ]),
      ).toEqual([])
  })

  it('never compares past history rows cut by the read limit', async () => {
    // Retried exports of window 23 fill the history read (720 rows exactly with 121 copies);
    // the newest window, where B may also serve, is read on its own and still alerts.
    const outcome = async (copies: number, withB: boolean) => {
      const db = createDb()
      const s = slack()
      for (let index = 1; index <= 12; index++) await healthy(A)(db, at(index))
      for (let index = 13; index <= 23; index++) await failing(C)(db, at(index))
      for (let copy = 0; copy < copies; copy++) await failing(C)(db, at(23))
      await failing(C)(db, at(24))
      if (withB) await metric(db, ORG_A, 'invocations', at(24), 500, B, true)
      const result = await tick(db, at(24), s.fetch, { config: NEWEST_ONLY })
      expect(result.windows).toHaveLength(1)
      expect(s.texts.filter((text) => text.includes('🔴 Ouvert : réponses HTTP 5xx'))).toHaveLength(
        1,
      )
      return s.texts.filter((text) => text.includes('📉'))
    }
    expect(await outcome(122, true)).toEqual([])
    expect(await outcome(122, false)).toEqual([])
    expect(await outcome(121, false)).toHaveLength(1)
    expect(await outcome(0, false)).toHaveLength(1)
  })

  it('never compares past loss markers cut by the read limit', async () => {
    // Markers of old buckets reaching into the first window; past the limit, unread ones could
    // cover any later window. Within it, the twelve A windows after the marked one are compared.
    const outcome = async (markers: number) => {
      const db = createDb()
      const s = slack()
      for (let index = 1; index <= 13; index++) await healthy(A)(db, at(index))
      for (let index = 14; index <= 24; index++) await failing(C)(db, at(index))
      for (let marker = 0; marker < markers; marker++)
        await loss(db, ORG_A, at(-marker), at(1) - 60_000, null)
      await tick(db, at(24), s.fetch, { config: SETTINGS })
      return s.texts.filter((text) => text.includes('📉'))
    }
    expect(await outcome(720)).toHaveLength(1)
    expect(await outcome(721)).toEqual([])
  })

  it('compares a full-length baseline read up to a cut window, quiet edges included', async () => {
    // A marker cuts window 1; window 2 is fully observed without traffic; A serves 3 to 13.
    const outcome = async (lost: boolean) => {
      const db = createDb()
      const s = slack()
      if (lost) await loss(db, ORG_A, at(1) - 60_000)
      await points(db, ORG_A, at(2), { invocations: 0, release: A })
      for (let index = 3; index <= 13; index++) await healthy(A)(db, at(index))
      await points(db, ORG_A, at(14), { invocations: 1000, wallMs: 200, release: B })
      await tick(db, at(14), s.fetch, { config: SETTINGS })
      return s.texts.filter((text) => text.includes('📉'))
    }
    expect(await outcome(false)).toHaveLength(1)
    expect(await outcome(true)).toHaveLength(1)
  })

  it('ignores a cut window only when the comparison could not reach it', async () => {
    // A marker cuts window 1; A serves 2 to 4 (15 minutes), B is slower in window 5. At 16
    // minutes the cut window is out of reach; at 20 minutes, the bound included, it is within.
    const outcome = async (minutes: number, lost: boolean) => {
      const db = createDb()
      const s = slack()
      if (lost) await loss(db, ORG_A, at(1) - 60_000)
      for (let index = 2; index <= 4; index++) await healthy(A)(db, at(index))
      await points(db, ORG_A, at(5), { invocations: 1000, wallMs: 200, release: B })
      const settings = config({ regression: {}, regressionWindowMinutes: minutes })
      await tick(db, at(5), s.fetch, { config: settings })
      return s.texts.filter((text) => text.includes('📉')).length
    }
    expect(await outcome(16, false)).toBe(1)
    expect(await outcome(16, true)).toBe(1)
    expect(await outcome(20, false)).toBe(1)
    expect(await outcome(20, true)).toBe(0)
  })

  it('never compares windows a receiver without loss tracking may have cut', async () => {
    // Release A's window 13, then an untracked write (earlier receiver version: before the
    // set, rollback, old version still serving) that may have dropped points unmarked.
    // `window13` writes release A's window 13 (else C's), received at `receivedAt`; `extra`
    // writes one more point.
    const outcome = async (window13: boolean | undefined, extra?: Window, receivedAt?: number) => {
      const db = createDb()
      const s = slack()
      for (let index = 1; index <= 12; index++) await healthy(A)(db, at(index))
      if (window13 === undefined) await failing(C)(db, at(13))
      else await points(db, ORG_A, at(13), { release: A, tracked: window13, receivedAt })
      for (let index = 14; index <= 24; index++) await failing(C)(db, at(index))
      if (extra) await extra(db, at(13))
      await tick(db, at(24), s.fetch, { config: SETTINGS })
      return s.texts.filter((text) => text.includes('📉'))
    }
    type OldWrite = {
      org?: string
      service?: string
      shift?: number
      receivedAt?: number
      tracked?: boolean
    }
    const oldWrite =
      (options: OldWrite): Window =>
      (db, end) =>
        metric(db, options.org ?? ORG_A, 'invocations', end + (options.shift ?? 0), 1, A, true, {
          service: options.service ?? 'autre-api',
          tracked: options.tracked ?? false,
          receivedAt: options.receivedAt,
        })
    expect(await outcome(undefined)).toHaveLength(1)
    // A window stored whole by the old receiver between tracked ones (rollback, then redeploy);
    // the same window from a tracked receiver is compared.
    expect(await outcome(true)).toHaveLength(1)
    expect(await outcome(false)).toEqual([])
    // The same window stamped ahead of its receipt by an exporter clock 15 minutes fast.
    expect(await outcome(true, undefined, at(10))).toHaveLength(1)
    expect(await outcome(false, undefined, at(10))).toEqual([])
    // One old write 3 minutes into a tracked window, by another service of the Organization.
    expect(await outcome(undefined, oldWrite({ shift: -120_000, tracked: true }))).toHaveLength(1)
    expect(await outcome(undefined, oldWrite({ shift: -120_000 }))).toEqual([])
    // An old request at window 10 that stored older points of another service may have dropped
    // window 13 entirely (exporter clock ahead): cut within the clock tolerance.
    expect(await outcome(true, oldWrite({ shift: at(10) - at(13), tracked: true }))).toHaveLength(1)
    expect(await outcome(true, oldWrite({ shift: at(10) - at(13) }))).toEqual([])
    // Stamped beyond the tolerance, the target's own untracked window is still cut.
    expect(await outcome(true, undefined, at(-30))).toHaveLength(1)
    expect(await outcome(false, undefined, at(-30))).toEqual([])
    // Another service's old point stamped a day ahead cuts only its own scope's windows.
    const ahead = oldWrite({ shift: 288 * (at(1) - at(0)), receivedAt: at(-30) })
    expect(await outcome(undefined, ahead)).toHaveLength(1)
    // Old writes before the compared windows, or of another Organization, cut nothing.
    expect(await outcome(undefined, oldWrite({ shift: at(-30) - at(13) }))).toHaveLength(1)
    expect(await outcome(undefined, oldWrite({ org: ORG_B }))).toHaveLength(1)
  })

  it('reads points and loss markers from one snapshot while an ingest commits', async () => {
    // Window 13 arrives in one ingest batch while the tick reads: release A's points with a
    // marker for release B's dropped points, or (witness) A's points alone.
    const outcome = async (lost: boolean) => {
      const db = createDb()
      const s = slack()
      for (let index = 1; index <= 12; index++) await healthy(A)(db, at(index))
      for (let index = 14; index <= 25; index++) await failing(C)(db, at(index))
      const ingest = async () => {
        await healthy(A)(db, at(13))
        if (lost) await loss(db, ORG_A, at(13) - 1)
      }
      await tick(ingestDuringPointRead(db, ingest), at(25), s.fetch, { config: SETTINGS })
      return s.texts.filter((text) => text.includes('📉'))
    }
    expect(await outcome(false)).toHaveLength(1)
    expect(await outcome(true)).toEqual([])
  })

  it('draws no conclusion across conflicting duplicates or missing data', async () => {
    const conflicting: Window = async (db, end) => {
      await metric(db, ORG_A, 'invocations', end, 1000, B, true)
      await metric(db, ORG_A, 'invocations', end, 0, B, true)
    }
    const missing: Window = async () => {}
    for (const between of [conflicting, missing])
      expect(
        await run([
          [healthy(A), 12],
          [between, 1],
          [failing(C), 12],
        ]),
      ).toEqual([])
  })
})
