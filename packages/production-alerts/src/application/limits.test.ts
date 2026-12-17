import { describe, expect, it } from 'vitest'
import { ConfigError } from '../config'
import type { Incident } from '../incident-types'
import { postSlackMessage } from '../slack'
import {
  at,
  config,
  createDb,
  exception,
  FP,
  metric,
  ORG_A,
  ORG_B,
  points,
  receipts,
  slack,
  target,
  tick,
} from './application.fixture'
import { APPLIED_WINDOW_BYTES, INCIDENT_BYTES } from './config'
import { readApplicationAlertsConfig } from './index'
import { MAX_TEXT_LENGTH } from './messages'
import type { AlertsD1Database } from './telemetry'

const DEGRADED_A =
  "⚠️ Monitoring dégradé — limite d'incidents atteinte sur Atelier Démo préproduction. Certaines nouvelles erreurs ne génèrent plus d'alertes individuelles."
const ONE_SLOT = { maxIncidentsPerScope: 1, maxRetainedPerScope: 2 }

async function burst(db: AlertsD1Database, orgId: string, end: number) {
  for (const fingerprint of FP) {
    await exception(db, orgId, end - 4 * 60_000, fingerprint)
    await exception(db, orgId, end - 3 * 60_000, fingerprint)
  }
}

describe('scheduled application alerts: capacity and isolation', () => {
  it("never lets one Organization's incidents refuse another's", async () => {
    const db = createDb()
    const s = slack()
    const settings = config({ incidents: ONE_SLOT })
    await points(db, ORG_A, at(1))
    await points(db, ORG_B, at(1))
    await burst(db, ORG_A, at(1))
    await tick(db, at(1), s.fetch, { config: settings })
    expect(s.texts.filter((text) => text === DEGRADED_A)).toHaveLength(1)

    await points(db, ORG_A, at(2))
    await points(db, ORG_B, at(2))
    await exception(db, ORG_B, at(2) - 4 * 60_000, FP[0]!)
    await exception(db, ORG_B, at(2) - 3 * 60_000, FP[0]!)
    const result = await tick(db, at(2), s.fetch, { config: settings })
    expect(result.degraded.map((scope) => scope.orgId)).toEqual([ORG_A])
    expect(s.texts.at(-1)).toContain(`org ${ORG_B}`)
    expect(s.texts.at(-1)).toContain('🔴 Ouvert')
    expect(() =>
      readApplicationAlertsConfig(config({ incidents: { ...ONE_SLOT, maxIncidents: 1 } })),
    ).toThrow(ConfigError)
  })

  it('refuses a stored book that exceeds lowered limits instead of sharing slots', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    await burst(db, ORG_A, at(1))
    await tick(db, at(1), s.fetch, { config: config({ incidents: { maxIncidentsPerScope: 3 } }) })
    expect(s.texts[0]).toContain('🔴 Ouvert')
    await points(db, ORG_A, at(2))
    await expect(
      tick(db, at(2), s.fetch, { config: config({ incidents: ONE_SLOT }) }),
    ).rejects.toThrow(ConfigError)
    expect(s.texts).toHaveLength(1)
    expect(
      readApplicationAlertsConfig(
        config({ targets: [target(ORG_A, 'A', 'b')], incidents: { maxRetainedIncidents: 100 } }),
      ).policy.maxIncidents,
    ).toBe(10)
  })

  it('warns again for a target removed and re-added, and frees its slots meanwhile', async () => {
    const db = createDb()
    const s = slack()
    const both = config({ incidents: ONE_SLOT })
    const onlyB = config({
      targets: [target(ORG_B, 'Comptoir Test', 'recette')],
      incidents: ONE_SLOT,
    })
    await points(db, ORG_A, at(1))
    await burst(db, ORG_A, at(1))
    await tick(db, at(1), s.fetch, { config: both })
    await points(db, ORG_B, at(2))
    await tick(db, at(2), s.fetch, { config: onlyB })
    await points(db, ORG_A, at(3))
    await burst(db, ORG_A, at(3))
    await tick(db, at(3), s.fetch, { config: both })
    expect(s.texts.filter((text) => text === DEGRADED_A)).toHaveLength(2)
    // The re-added scope starts from an empty share: one of its fingerprints opened again.
    expect(s.texts.filter((text) => text.includes('🔴 Ouvert'))).toHaveLength(2)
  })

  it('withholds monitoring recovery while exception evidence is partial', async () => {
    const db = createDb()
    const s = slack()
    const partial = config({
      targets: [{ ...target(ORG_A, 'Atelier Démo', 'préproduction'), exceptions: 'partial' }],
      incidents: ONE_SLOT,
    })
    await points(db, ORG_A, at(1), { http5xx: 20 })
    await burst(db, ORG_A, at(1))
    await tick(db, at(1), s.fetch, { config: partial })
    expect(s.texts.filter((text) => text === DEGRADED_A)).toHaveLength(1)
    for (let index = 2; index <= 20; index++) {
      await points(db, ORG_A, at(index))
      await tick(db, at(index), s.fetch, { config: partial })
    }
    expect(s.texts.some((text) => text.startsWith('✅ Monitoring rétabli'))).toBe(false)
  })

  it('keeps a burst digest within the receipt limit and delivers it', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    for (let group = 0; group < 10; group++) {
      const fingerprint = group.toString(16).padStart(32, '0')
      for (let release = 0; release < 5; release++) {
        const name = `${release}.${'x'.repeat(62)}`
        await exception(db, ORG_A, at(1) - 4 * 60_000, fingerprint, name)
        await exception(db, ORG_A, at(1) - 3 * 60_000, fingerprint, name)
      }
    }
    const result = await tick(db, at(1), s.fetch)
    expect(result.deliveries.map((item) => item.outcome)).toEqual(['confirmed'])
    expect(s.texts[0]!.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH + 40)
    expect(s.texts[0]).toMatch(/… et \d+ autres transitions$/)
    expect((await receipts(db)).map((row) => row.status)).toEqual(['confirmed'])
  })

  it('sizes the incident book budget on the largest valid incident', () => {
    const token = 'x'.repeat(63)
    const time = '2026-12-01T10:00:00.000Z'
    const window = { start: time, end: time, status: 'low-traffic', counted: false }
    const incident: Incident = {
      id: `${'o'.repeat(64)}|${token}|${token}|${'f'.repeat(32)}|${time}`,
      key: `${'o'.repeat(64)}|${token}|${token}|${'f'.repeat(32)}`,
      scope: { orgId: 'o'.repeat(64), service: token, environment: token },
      signal: 'exception',
      fingerprint: 'f'.repeat(32),
      status: 'resolved',
      episode: 999_999,
      openedAt: time,
      firstBreachAt: time,
      lastBreachAt: time,
      lastEvidenceAt: time,
      recoveryStartedAt: time,
      resolvedAt: time,
      breachWindows: 999_999,
      peak: { count: 999_999_999, invocations: 999_999_999, window: { start: time, end: time } },
      exceptions: {
        count: 999_999_999,
        firstObservedAt: time,
        lastObservedAt: time,
        errorTypes: Array.from({ length: 4 }, () => `E${'x'.repeat(63)}`),
        runtimes: ['browser', 'server'],
        releases: Array.from({ length: 5 }, () => ({
          release: `r${'x'.repeat(63)}`,
          count: 999_999_999,
          firstObservedAt: time,
          lastObservedAt: time,
        })),
        truncated: true,
      },
      windows: [],
      floor: time,
      replayUntil: time,
    }
    expect(JSON.stringify(incident).length + 1).toBeLessThanOrEqual(INCIDENT_BYTES)
    expect(JSON.stringify(window).length + 1).toBeLessThanOrEqual(APPLIED_WINDOW_BYTES)
    const sixHours = 6 * 3_600_000
    expect(() =>
      readApplicationAlertsConfig(
        config({ incidents: { maxLatenessMs: sixHours, maxRetainedPerScope: 100 } }),
      ),
    ).toThrow(ConfigError)
  })
})

describe('scheduled application alerts: evidence', () => {
  it('never pools a release that reports invocations without its own counters', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1), { http5xx: 10 })
    await tick(db, at(1), s.fetch)
    for (let index = 2; index <= 12; index++) {
      await points(db, ORG_A, at(index), { release: '1.0.0' })
      await metric(db, ORG_A, 'invocations', at(index), 100, '1.1.0', true)
      await tick(db, at(index), s.fetch)
    }
    expect(s.texts.some((text) => text.includes('✅ Rétabli'))).toBe(false)
  })

  it('never recovers or compares on counters above invocations or borrowed from a release', async () => {
    const db = createDb()
    const s = slack()
    const settings = config({ regression: {} })
    await points(db, ORG_A, at(1), { http5xx: 10 })
    for (let index = 2; index <= 12; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.0.0' })
    for (let index = 13; index <= 24; index++) {
      // The candidate reports no errors of its own; the old release reports errors only.
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.1.0' })
      await metric(db, ORG_A, 'http_5xx', at(index), 100, '1.0.0', true)
    }
    for (let index = 25; index <= 32; index++)
      await points(db, ORG_A, at(index), { invocations: 100, failures: 101 })
    await tick(db, at(1), s.fetch, { config: settings })
    for (let index = 2; index <= 32; index++)
      await tick(db, at(index), s.fetch, { config: settings })
    expect(s.texts.filter((text) => text.includes('📉'))).toEqual([])
    // Recovered once on the valid windows; the contradictory ones never count as evidence.
    expect(s.texts.filter((text) => text.includes('✅ Rétabli'))).toHaveLength(1)
  })

  it('compares the latest release change even when it was seen only in partial windows', async () => {
    const db = createDb()
    const s = slack()
    const settings = config({ regression: {} })
    for (let index = 1; index <= 12; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.0.0' })
    // 1.1.0 fails 8 % but never reports its failures counter: partial, never compared.
    for (let index = 13; index <= 24; index++) {
      await metric(db, ORG_A, 'invocations', at(index), 1000, '1.1.0', true)
      await metric(db, ORG_A, 'coverage', at(index), 1, '1.1.0', false)
      await metric(db, ORG_A, 'http_5xx', at(index), 80, '1.1.0', true)
    }
    for (let index = 25; index <= 36; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, http5xx: 50, release: '1.2.0' })
    for (let index = 1; index <= 36; index++)
      await tick(db, at(index), s.fetch, { config: settings })
    expect(s.texts.filter((text) => text.includes('📉'))).toEqual([])
  })

  it('keeps attributable errors of a partial window when another release has none', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1), { invocations: 5, http5xx: 5, release: '1.0.0' })
    await metric(db, ORG_A, 'http_5xx', at(1), 1, '1.1.0', true)
    await tick(db, at(1), s.fetch)
    expect(s.texts.some((text) => text.includes('🔴'))).toBe(true)
  })

  it('never lets distinct invalid release labels borrow each other’s counters', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1), { http5xx: 10 })
    for (let index = 2; index <= 10; index++) {
      await metric(db, ORG_A, 'invocations', at(index), 100, 'bad label/one', true)
      await metric(db, ORG_A, 'coverage', at(index), 1, 'bad label/one', false)
      await metric(db, ORG_A, 'http_5xx', at(index), 0, 'bad label/two', true)
      await metric(db, ORG_A, 'failures', at(index), 0, 'bad label/two', true)
    }
    for (let index = 1; index <= 10; index++) await tick(db, at(index), s.fetch)
    expect(s.texts.filter((text) => text.includes('✅ Rétabli'))).toEqual([])
  })

  it('keeps comparing a release after an early clean window', async () => {
    const db = createDb()
    const s = slack()
    const settings = config({ regression: {} })
    for (let index = 1; index <= 12; index++)
      await points(db, ORG_A, at(index), { invocations: 1000, release: '1.0.0' })
    await points(db, ORG_A, at(13), { invocations: 1000, release: '1.1.0' })
    await tick(db, at(13), s.fetch, { config: settings })
    for (let index = 14; index <= 24; index++) {
      await points(db, ORG_A, at(index), { invocations: 1000, http5xx: 50, release: '1.1.0' })
      await tick(db, at(index), s.fetch, { config: settings })
    }
    expect(s.texts.filter((text) => text.includes('📉'))).toHaveLength(1)
  })

  it('rejects clock settings that leave no window to evaluate', () => {
    const settings = config({
      ingestionDelayMinutes: 20,
      maxCatchUpWindows: 4,
      incidents: { maxLatenessMs: 20 * 60_000, recoveryMs: 15 * 60_000 },
    })
    expect(() => readApplicationAlertsConfig(settings)).toThrow(ConfigError)
  })
})

describe('scheduled application alerts: receipts and Slack', () => {
  it("ages out a retired evaluator's receipts", async () => {
    const db = createDb()
    const old = Date.now() - 8 * 86_400_000
    await db
      .prepare(
        `INSERT INTO application_alert_deliveries (evaluator, id, kind, org_id, service,
           environment, transitions, text, status, writer, created_at, updated_at)
         VALUES ('retired', 'incidents:x', 'incidents', ?, 'atelier-api', 'staging', 1, 'x',
           'confirmed', 'w', ?, ?)`,
      )
      .bind(ORG_A, old, old)
      .run()
    await points(db, ORG_A, at(1))
    await tick(db, at(1), slack().fetch)
    expect(await receipts(db)).toEqual([])
  })

  it('treats Slack errors that may follow a post as ambiguous', async () => {
    const destination = { token: crypto.randomUUID(), channel: 'C0FIXTURE01' }
    const answer = (body: unknown) =>
      postSlackMessage(async () => Response.json(body), destination, 'synthetic')
    expect(await answer({ ok: false, error: 'internal_error' })).toBe('ambiguous')
    expect(await answer({ ok: false, error: 'fatal_error' })).toBe('ambiguous')
    expect(await answer({ ok: false, error: 'channel_not_found' })).toBe('refused')
  })
})
