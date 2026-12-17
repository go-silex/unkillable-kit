import { describe, expect, it } from 'vitest'
import { ConfigError } from '../config'
import { postSlackMessage } from '../slack'
import {
  at,
  config,
  createDb,
  exception,
  FP,
  ORG_A,
  ORG_B,
  points,
  receipts,
  SLACK_ENV,
  slack,
  target,
  tick,
} from './application.fixture'
import { readApplicationAlertsConfig, runApplicationAlerts } from './index'
import type { AlertsD1Database } from './telemetry'

const DEGRADED_A =
  "⚠️ Monitoring dégradé — limite d'incidents atteinte sur Atelier Démo préproduction. Certaines nouvelles erreurs ne génèrent plus d'alertes individuelles."
const DEGRADED_B =
  "⚠️ Monitoring dégradé — limite d'incidents atteinte sur Comptoir Test recette. Certaines nouvelles erreurs ne génèrent plus d'alertes individuelles."
/** One open incident per scope: a second recurring fingerprint cannot get a slot. */
const SATURABLE = config({
  incidents: {
    maxIncidents: 2,
    maxIncidentsPerScope: 1,
    maxRetainedIncidents: 4,
    maxRetainedPerScope: 2,
  },
})

async function burst(db: AlertsD1Database, orgId: string, end: number) {
  for (const fingerprint of FP) {
    await exception(db, orgId, end - 4 * 60_000, fingerprint)
    await exception(db, orgId, end - 3 * 60_000, fingerprint)
  }
}

async function healthy(db: AlertsD1Database, end: number) {
  await points(db, ORG_A, end)
  await points(db, ORG_B, end)
}

function count(texts: readonly string[], text: string) {
  return texts.filter((item) => item === text).length
}

describe('scheduled application alerts: degraded monitoring', () => {
  it('warns once per episode, recovers once on complete evidence and warns again on recurrence', async () => {
    const db = createDb()
    const s = slack()
    const run = (end: number) => tick(db, end, s.fetch, { config: SATURABLE })
    const restored = () => s.texts.filter((text) => text.startsWith('✅ Monitoring rétabli'))

    await healthy(db, at(1))
    await burst(db, ORG_A, at(1))
    const first = await run(at(1))
    expect(first.degraded).toEqual([
      { orgId: ORG_A, service: 'atelier-api', environment: 'staging' },
    ])
    expect(count(s.texts, DEGRADED_A)).toBe(1)
    expect(s.texts.filter((text) => text.includes('🔴 Ouvert'))).toHaveLength(1)

    // Persistent saturation, a duplicate tick and concurrent ticks add no warning.
    await healthy(db, at(2))
    await burst(db, ORG_A, at(2))
    await run(at(2))
    expect((await run(at(2))).status).toBe('idle')
    await healthy(db, at(3))
    await burst(db, ORG_A, at(3))
    await Promise.all([run(at(3)), run(at(3))])
    expect(count(s.texts, DEGRADED_A)).toBe(1)

    // Silence is not recovery: no data for three windows.
    for (let index = 4; index <= 6; index++) await run(at(index))
    expect(restored()).toEqual([])

    // The incident recovers in a tick whose last window has no data: still no monitoring recovery.
    for (let index = 7; index <= 11; index++) {
      await healthy(db, at(index))
      await run(at(index))
    }
    await healthy(db, at(12))
    const gap = await run(at(13))
    expect(gap.windows).toHaveLength(2)
    expect(s.texts.at(-1)).toContain('✅ Rétabli')
    expect(restored()).toEqual([])

    for (let index = 14; index <= 16; index++) {
      await healthy(db, at(index))
      await run(at(index))
    }
    expect(restored()).toEqual([
      "✅ Monitoring rétabli — capacité d'incidents normale sur Atelier Démo préproduction. Les nouvelles erreurs génèrent de nouveau des alertes individuelles ; celles survenues pendant la saturation ont pu ne pas en générer.",
    ])

    await healthy(db, at(17))
    await burst(db, ORG_A, at(17))
    await run(at(17))
    expect(count(s.texts, DEGRADED_A)).toBe(2)
    expect(restored()).toHaveLength(1)
    const monitoring = (await receipts(db)).filter((row) => row.kind.startsWith('monitoring'))
    expect(monitoring.map((row) => [row.org_id, row.kind, row.status])).toEqual([
      [ORG_A, 'monitoring-degraded', 'confirmed'],
      [ORG_A, 'monitoring-restored', 'confirmed'],
      [ORG_A, 'monitoring-degraded', 'confirmed'],
    ])
  })

  it('warns each saturated scope with its own trusted labels', async () => {
    const db = createDb()
    const s = slack()
    await healthy(db, at(1))
    await burst(db, ORG_A, at(1))
    await burst(db, ORG_B, at(1))
    await tick(db, at(1), s.fetch, { config: SATURABLE })
    expect(count(s.texts, DEGRADED_A)).toBe(1)
    expect(count(s.texts, DEGRADED_B)).toBe(1)
  })

  it('does not recover monitoring on a tick that skipped windows past the lateness horizon', async () => {
    const db = createDb()
    const s = slack()
    const run = (end: number) => tick(db, end, s.fetch, { config: SATURABLE })
    await healthy(db, at(1))
    await burst(db, ORG_A, at(1))
    await run(at(1))
    for (let index = 2; index <= 40; index++) await healthy(db, at(index))

    const late = await run(at(40))
    expect(late.skippedWindows).toBeGreaterThan(0)
    expect(s.texts.at(-1)).toContain('✅ Rétabli')
    expect(late.degraded).toHaveLength(1)
    await healthy(db, at(41))
    expect((await run(at(41))).degraded).toEqual([])
    expect(s.texts.filter((text) => text.startsWith('✅ Monitoring rétabli'))).toHaveLength(1)
  })

  it('withholds monitoring recovery on dropped exception records or unsafe totals', async () => {
    type Spoil = (db: AlertsD1Database, end: number) => Promise<unknown>
    const none: Spoil = async () => {}
    const dropped: Spoil = (db, end) => exception(db, ORG_A, end - 60_000, FP[1]!, 'preview build')
    const unsafe: Spoil = (db, end) =>
      points(db, ORG_A, end, { invocations: Number.MAX_SAFE_INTEGER, release: '2.0.0' })
    for (const [spoil, recoveries] of [
      [none, 1],
      [dropped, 0],
      [unsafe, 0],
    ] as const) {
      const db = createDb()
      const s = slack()
      await healthy(db, at(1))
      await burst(db, ORG_A, at(1))
      await tick(db, at(1), s.fetch, { config: SATURABLE })
      for (let index = 2; index <= 30; index++) {
        await healthy(db, at(index))
        await spoil(db, at(index))
        await tick(db, at(index), s.fetch, { config: SATURABLE })
      }
      expect(s.texts.filter((text) => text.startsWith('✅ Monitoring rétabli'))).toHaveLength(
        recoveries,
      )
    }
  })
})

describe('scheduled application alerts: release regression', () => {
  it('reports a regression once, from versioned aggregates', async () => {
    const db = createDb()
    const s = slack()
    for (let index = 1; index <= 12; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.0.0' })
    for (let index = 13; index <= 24; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, http5xx: 50, release: '1.1.0' })
    const run = (end: number) => tick(db, end, s.fetch, { config: config({ regression: {} }) })

    await run(at(24))
    const regressions = () => s.texts.filter((text) => text.includes('📉'))
    expect(regressions()).toHaveLength(1)
    expect(regressions()[0]).toContain('Version `1.0.0` → `1.1.0`')
    expect(regressions()[0]).toContain('taux de réponses HTTP 5xx : 0,00 % → 5,00 %')
    await points(db, ORG_A, at(25), { invocations: 1000, http5xx: 50, release: '1.1.0' })
    await run(at(25))
    expect(regressions()).toHaveLength(1)
  })

  it('stays silent without a release change or when disabled', async () => {
    const db = createDb()
    const s = slack()
    for (let index = 1; index <= 24; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.0.0' })
    await tick(db, at(24), s.fetch, { config: config({ regression: {} }) })
    expect(s.texts).toEqual([])
  })
})

describe('application alerts configuration and Slack outcomes', () => {
  it('rejects markup in labels, repeated targets and impossible catch-up', () => {
    const invalid = [
      config({ targets: [target(ORG_A, '<!channel>', 'recette')] }),
      config({ targets: [target(ORG_A, 'A', 'b'), target(ORG_A, 'C', 'd')] }),
      config({ maxCatchUpWindows: 36 }),
      config({ incidents: { maxRetainedIncidents: 1000, maxRetainedPerScope: 50 } }),
      config({ targets: [] }),
      '{',
    ]
    for (const text of invalid)
      expect(() => readApplicationAlertsConfig(text), text).toThrow(ConfigError)
    expect(readApplicationAlertsConfig(config()).targets[0]).toMatchObject({
      application: 'Atelier Démo',
      environmentLabel: 'préproduction',
      exceptions: 'complete',
    })
  })

  it('needs Slack settings only to send', async () => {
    const db = createDb()
    const options = { now: new Date(at(1)), fetch: slack().fetch, dryRun: false }
    await expect(runApplicationAlerts(db, config(), {}, options)).rejects.toThrow(ConfigError)
    expect(
      (await runApplicationAlerts(db, config(), {}, { ...options, dryRun: true })).status,
    ).toBe('dry-run')
    expect((await runApplicationAlerts(db, config(), SLACK_ENV, options)).status).toBe('committed')
  })

  it('classifies Slack answers without claiming delivery', async () => {
    const destination = { token: crypto.randomUUID(), channel: 'C0FIXTURE01' }
    const answer = async (response: Response | Error) =>
      postSlackMessage(
        async () => {
          if (response instanceof Error) throw response
          return response
        },
        destination,
        'synthetic',
      )
    expect(await answer(Response.json({ ok: true }))).toBe('confirmed')
    expect(await answer(Response.json({ ok: false }))).toBe('refused')
    expect(await answer(new Response('', { status: 429 }))).toBe('refused')
    expect(await answer(new Response('', { status: 302 }))).toBe('refused')
    expect(await answer(new Response('', { status: 502 }))).toBe('ambiguous')
    expect(await answer(new Response('not json'))).toBe('ambiguous')
    expect(await answer(Response.json({}))).toBe('ambiguous')
    expect(await answer(new Error('timeout'))).toBe('ambiguous')
  })
})
