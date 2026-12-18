import { describe, expect, it } from 'vitest'
import {
  at,
  config,
  createDb,
  metric,
  ORG_A,
  ORG_B,
  points,
  slack,
  tick,
} from './application.fixture'
import { readApplicationAlertsConfig } from './config'
import { releaseSample } from './measure'
import { type AlertsD1Database, readTargetTelemetry } from './telemetry'

/** The longest comparison: 72 windows of history per tick. */
const LONGEST = config({ regression: {}, regressionWindowMinutes: 180 })
const A = '1.0.0'
const B = '1.1.0'
const C = '1.2.0'
const HTTP_5XX_OPENED = '🔴 Ouvert : réponses HTTP 5xx'

/** Both releases of a gradual rollout report their five points: ten rows per window. */
async function rollout(db: AlertsD1Database, orgId: string, end: number, http5xx = 0) {
  await points(db, orgId, end, { invocations: 500, release: A })
  await points(db, orgId, end, { invocations: 500, http5xx, release: B })
}

function opened(texts: readonly string[]) {
  return texts.filter((text) => text.includes(HTTP_5XX_OPENED))
}

describe('scheduled application alerts: read budgets', () => {
  it('alerts on a breach in the newest window behind a saturated multi-release history', async () => {
    const db = createDb()
    const s = slack()
    // 180 minutes × two releases × five metrics, plus one identical re-delivery: 725 rows reach
    // past the single 720-row read the newest window used to share with its history.
    for (let index = 1; index <= 71; index++) await rollout(db, ORG_A, at(index))
    await points(db, ORG_A, at(30), { invocations: 500, release: A })
    await tick(db, at(71), s.fetch, { config: LONGEST })
    expect(s.texts).toEqual([])

    await rollout(db, ORG_A, at(72), 50)
    const result = await tick(db, at(72), s.fetch, { config: LONGEST })
    expect(result.windows).toEqual([
      { start: new Date(at(71)).toISOString(), end: new Date(at(72)).toISOString() },
    ])
    expect(opened(s.texts)).toHaveLength(1)
    expect(opened(s.texts)[0]).toContain('Atelier Démo préproduction')
    expect(opened(s.texts)[0]).toContain('50 sur 1000 invocations')
  })

  it('keeps the newest window whole when catch-up windows fill their own read', async () => {
    const db = createDb()
    const s = slack()
    // Twelve evaluated windows in one tick; re-deliveries of the oldest one overflow 720 rows.
    for (let index = 1; index <= 11; index++) await points(db, ORG_A, at(index))
    for (let copy = 0; copy < 150; copy++) await points(db, ORG_A, at(1))
    await points(db, ORG_A, at(12), { http5xx: 10 })
    const result = await tick(db, at(12), s.fetch)
    expect(result.windows).toHaveLength(12)
    expect(opened(s.texts)).toHaveLength(1)
    expect(opened(s.texts)[0]).toContain('10 sur 100 invocations')
  })

  it('keeps each scope to its own budget', async () => {
    const db = createDb()
    const s = slack()
    for (let index = 1; index <= 71; index++) {
      // Another Organization saturates its own history with three releases.
      await rollout(db, ORG_B, at(index))
      await points(db, ORG_B, at(index), { invocations: 500, release: C })
      // Another service of the same Organization writes as many rows.
      for (const release of [A, B, C])
        for (let row = 0; row < 5; row++)
          await metric(db, ORG_A, 'invocations', at(index), 100, release, true, {
            service: 'autre-api',
          })
      await points(db, ORG_A, at(index))
    }
    await tick(db, at(71), s.fetch, { config: LONGEST })
    await points(db, ORG_A, at(72), { http5xx: 10 })
    await rollout(db, ORG_B, at(72))
    await points(db, ORG_B, at(72), { invocations: 500, release: C })
    await tick(db, at(72), s.fetch, { config: LONGEST })
    expect(opened(s.texts)).toHaveLength(1)
    expect(opened(s.texts)[0]).toContain('Atelier Démo préproduction')
  })

  it('never settles a comparison on a baseline cut by the history read', async () => {
    // A catch-up tick evaluates A's last window, at B's error rate, and twelve B windows. Re-
    // deliveries of window 2 cut A's history; once window 2 leaves the lookback, it fits again.
    const settings = config({ regression: {}, maxCatchUpWindows: 13 })
    const outcome = async (copies: number) => {
      const db = createDb()
      const s = slack()
      for (let index = 2; index <= 12; index++)
        await points(db, ORG_A, at(index), { invocations: 1000, release: A })
      for (let copy = 0; copy < copies; copy++)
        await points(db, ORG_A, at(2), { invocations: 1000, release: A })
      await points(db, ORG_A, at(13), { invocations: 1000, http5xx: 50, release: A })
      for (let index = 14; index <= 26; index++)
        await points(db, ORG_A, at(index), { invocations: 1000, http5xx: 50, release: B })
      const regressions = () => s.texts.filter((text) => text.includes('📉'))
      await tick(db, at(25), s.fetch, { config: settings })
      const first = regressions().length
      await tick(db, at(26), s.fetch, { config: settings })
      return [first, regressions().length]
    }
    // Whole history: compared at once. Cut history: nothing compared, then compared once whole.
    expect(await outcome(0)).toEqual([1, 1])
    expect(await outcome(150)).toEqual([0, 1])
  })

  it('marks truncated history windows unread, never the evaluated ones', async () => {
    // History (window 0, window 23] holds 115 rows plus five per re-delivery of window 23.
    const read = async (copies: number) => {
      const db = createDb()
      for (let index = 1; index <= 12; index++)
        await points(db, ORG_A, at(index), { invocations: 1000, release: A })
      for (let index = 13; index <= 23; index++)
        await points(db, ORG_A, at(index), { invocations: 1000, http5xx: 50, release: C })
      for (let copy = 0; copy < copies; copy++)
        await points(db, ORG_A, at(23), { invocations: 1000, http5xx: 50, release: C })
      await points(db, ORG_A, at(24), { invocations: 1000, http5xx: 50, release: C })
      const scope = readApplicationAlertsConfig(config()).targets[0]!
      const telemetry = await readTargetTelemetry(
        db,
        scope,
        { metricsFrom: at(0), from: at(23), to: at(24) },
        10,
      )
      return [22, 23, 24].map((index) => {
        const window = releaseSample(scope, telemetry, at(index))
        return { unread: window.unread, sampled: window.sample !== undefined }
      })
    }
    // Exactly at the limit: complete history.
    expect(await read(121)).toEqual([
      { unread: false, sampled: true },
      { unread: false, sampled: true },
      { unread: false, sampled: true },
    ])
    // One row past it: the cut history window is unread, never a clean sample.
    expect(await read(122)).toEqual([
      { unread: false, sampled: true },
      { unread: true, sampled: false },
      { unread: false, sampled: true },
    ])
  })
})
