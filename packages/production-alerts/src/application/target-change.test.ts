import { afterEach, describe, expect, it, vi } from 'vitest'
import { at, config, createDb, points, SLACK_ENV, slack, target, tick } from './application.fixture'
import { scheduledApplicationAlerts } from './index'
import type { AlertsD1Database } from './telemetry'

afterEach(() => {
  vi.unstubAllGlobals()
})

const org = (index: number) => `org-fixture-${index}`
const targets = (indexes: number[], label = 'recette') =>
  config({ targets: indexes.map((index) => target(org(index), `Atelier ${index}`, label)) })

const SEVEN = [1, 2, 3, 4, 5, 6, 7]
/** With the default catch-up of 12 windows after `at(1)`: the last tick that skips none. */
const ON_TIME = at(13)
const LATE = at(14)
const REFUSED = 'The application alert targets changed after the catch-up limit'

/** Every stored column, so any write shows. */
async function stored(db: AlertsD1Database): Promise<unknown> {
  return {
    state: await db.prepare('SELECT * FROM application_alert_state ORDER BY rowid').all(),
    deliveries: await db.prepare('SELECT * FROM application_alert_deliveries ORDER BY rowid').all(),
  }
}

/**
 * An evaluator that committed `at(1)` with one open incident per scope. Its receipts look
 * abandoned, so any later commit would also mark them `ambiguous`.
 */
async function evaluatedOnce(indexes: number[]) {
  const db = createDb()
  for (const index of indexes) await points(db, org(index), at(1), { http5xx: 10 })
  const first = await tick(db, at(1), slack().fetch, { config: targets(indexes) })
  expect(first.deliveries.map((item) => item.outcome)).toEqual(indexes.map(() => 'confirmed'))
  await db
    .prepare("UPDATE application_alert_deliveries SET status = 'sending', created_at = 0")
    .run()
  // Breaches in the last windows: a tick accepted with a new scope would have a message to send.
  for (const end of [ON_TIME, LATE])
    for (const index of [...SEVEN, 8]) await points(db, org(index), end, { http5xx: 10 })
  return { db, s: slack(), before: await stored(db) }
}

describe('scheduled application alerts: target changes', () => {
  it.each([
    ['removal from 7 to 4', SEVEN, [1, 2, 3, 4]],
    ['replacement at the same size', [1, 2], [1, 8]],
    ['addition', [1, 2], [1, 2, 8]],
  ])('refuses a late %s without writing or sending, on every tick', async (_name, from, to) => {
    const { db, s, before } = await evaluatedOnce(from)
    for (const end of [LATE, at(15), at(40)])
      await expect(tick(db, end, s.fetch, { config: targets(to) })).rejects.toThrow(REFUSED)
    expect(await stored(db)).toEqual(before)
    expect(s.calls).not.toHaveBeenCalled()

    // The same targets still catch up, skipping a window; the change is then on time.
    const restored = await tick(db, LATE, s.fetch, { config: targets(from) })
    expect(restored).toMatchObject({ status: 'committed', skippedWindows: 1 })
    const changed = await tick(db, at(15), s.fetch, { config: targets(to) })
    expect(changed).toMatchObject({ status: 'committed', skippedWindows: 0 })
  })

  it.each([
    ['removal', SEVEN, [1, 2, 3, 4]],
    ['replacement', [1, 2], [1, 8]],
    ['addition', [1, 2], [1, 2, 8]],
  ])('accepts a %s on time, by the scheduled clock', async (_name, from, to) => {
    const { db, s } = await evaluatedOnce(from)
    // By the wall clock, these fixture windows are long past the lateness horizon.
    expect(Date.now()).toBeGreaterThan(at(100))
    const result = await tick(db, ON_TIME, s.fetch, { config: targets(to) })
    expect(result).toMatchObject({ status: 'committed', skippedWindows: 0 })
    expect(result.windows).toHaveLength(12)
  })

  it('still catches up late when only the order and the labels changed', async () => {
    const { db, s } = await evaluatedOnce([1, 2, 3])
    const result = await tick(db, LATE, s.fetch, { config: targets([3, 1, 2], 'préproduction') })
    expect(result).toMatchObject({ status: 'committed', skippedWindows: 1, strandedDeliveries: 3 })
    expect(result.windows).toHaveLength(12)
  })

  it('never treats a first evaluation as a change', async () => {
    const { db, s } = await evaluatedOnce([1, 2])
    const fresh = JSON.stringify({ ...JSON.parse(targets([1, 8])), evaluator: 'fresh' })
    const result = await tick(db, at(40), s.fetch, { config: fresh })
    expect(result).toMatchObject({ status: 'committed', skippedWindows: 0 })
  })

  it('reports the skipped windows of a late change in a dry run, without writing', async () => {
    const { db, s, before } = await evaluatedOnce(SEVEN)
    const options = { config: targets([1, 2, 3, 8]), dryRun: true }
    const result = await tick(db, LATE, s.fetch, options)
    expect(result).toMatchObject({ status: 'dry-run', skippedWindows: 1 })
    expect(result.deliveries.map((item) => item.scope.orgId)).toEqual([org(8)])
    expect(await stored(db)).toEqual(before)
    expect(s.calls).not.toHaveBeenCalled()
  })

  it('fails the Cron invocation with a message that names no scope', async () => {
    const { db, s, before } = await evaluatedOnce([1, 2])
    vi.stubGlobal('fetch', s.fetch)
    const error = await scheduledApplicationAlerts({ scheduledTime: LATE + 2 * 60_000 }, db, {
      ...SLACK_ENV,
      APPLICATION_ALERTS_CONFIG: targets([1]),
    }).catch((reason: unknown) => reason)
    expect(String(error)).toContain(REFUSED)
    expect(String(error)).toContain('operator intervention required')
    expect(String(error)).not.toContain('org-fixture')
    expect(await stored(db)).toEqual(before)
    expect(s.calls).not.toHaveBeenCalled()
  })
})
