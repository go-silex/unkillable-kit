import { afterEach, describe, expect, it, vi } from 'vitest'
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
  slack,
  T0,
  tick,
} from './application.fixture'
import { type AlertsD1Database, scheduledApplicationAlerts } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

async function recurringException(db: AlertsD1Database, orgId: string, end: number) {
  await exception(db, orgId, end - 4 * 60_000, FP[0]!)
  await exception(db, orgId, end - 3 * 60_000, FP[0]!)
}

describe('scheduled application alerts: incidents and delivery', () => {
  it('alerts a recurring server exception while the series is healthy, then recovers once', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    await points(db, ORG_B, at(1))
    await recurringException(db, ORG_A, at(1))

    const first = await tick(db, at(1), s.fetch)
    expect(first.status).toBe('committed')
    expect(first.deliveries.map((item) => [item.kind, item.outcome])).toEqual([
      ['incidents', 'confirmed'],
    ])
    expect(s.texts[0]).toContain('*Incidents applicatifs — Atelier Démo préproduction*')
    expect(s.texts[0]).toContain(`org ${ORG_A} · service atelier-api · env staging`)
    expect(s.texts[0]).toContain(`🔴 Ouvert : \`TypeError\` (empreinte \`${FP[0]}\`)`)
    expect(s.texts[0]).toContain('2 sur 100 invocations')
    expect(s.texts[0]).toContain('versions `1.0.0` (2)')

    for (let index = 2; index <= 9; index++) {
      await points(db, ORG_A, at(index))
      await tick(db, at(index), s.fetch)
    }
    expect(s.texts).toHaveLength(2)
    expect(s.texts[1]).toContain(`✅ Rétabli : \`TypeError\` (empreinte \`${FP[0]}\`)`)
    expect((await receipts(db)).map((row) => row.status)).toEqual(['confirmed', 'confirmed'])
  })

  it('renders without writing or sending in a dry run', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    await recurringException(db, ORG_A, at(1))

    const dry = await tick(db, at(1), s.fetch, { dryRun: true })
    expect(dry.status).toBe('dry-run')
    expect(dry.deliveries).toHaveLength(1)
    expect(dry.deliveries[0]).toMatchObject({ kind: 'incidents', outcome: 'planned' })
    expect(dry.deliveries[0]!.text).toContain('🔴 Ouvert')
    expect(s.calls).not.toHaveBeenCalled()
    expect(await receipts(db)).toEqual([])
    const state = await db.prepare('SELECT COUNT(*) AS n FROM application_alert_state').first()
    expect(state).toEqual({ n: 0 })

    // The dry run consumed nothing: a real tick still alerts.
    expect((await tick(db, at(1), s.fetch)).deliveries).toHaveLength(1)
  })

  it('sends once for duplicate and concurrent ticks', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    await recurringException(db, ORG_A, at(1))

    const results = await Promise.all([tick(db, at(1), s.fetch), tick(db, at(1), s.fetch)])
    const statuses = results.map((result) => result.status).sort()
    expect(statuses[0]).toBe('committed')
    expect(['concurrent', 'idle']).toContain(statuses[1])
    expect((await tick(db, at(1), s.fetch)).status).toBe('idle')
    expect(s.calls).toHaveBeenCalledTimes(1)
    expect(await receipts(db)).toHaveLength(1)
  })

  it('records a refusal and never replays it', async () => {
    const db = createDb()
    const s = slack(async () => Response.json({ ok: false, error: 'channel_not_found' }))
    await points(db, ORG_A, at(1))
    await recurringException(db, ORG_A, at(1))

    const result = await tick(db, at(1), s.fetch)
    expect(result.deliveries[0]!.outcome).toBe('refused')
    expect(result.errors).toEqual(['Slack refused incidents'])
    await points(db, ORG_A, at(2))
    await tick(db, at(2), s.fetch)
    expect(s.calls).toHaveBeenCalledTimes(1)
    expect((await receipts(db))[0]!.status).toBe('refused')
  })

  it('records an ambiguous send, never replays it and flags stranded receipts', async () => {
    const db = createDb()
    const s = slack(async () => {
      throw new TypeError('network')
    })
    await points(db, ORG_A, at(1))
    await recurringException(db, ORG_A, at(1))

    const result = await tick(db, at(1), s.fetch)
    expect(result.deliveries[0]!.outcome).toBe('ambiguous')
    expect(result.errors).toEqual(['Slack did not confirm incidents'])
    expect((await receipts(db))[0]!.status).toBe('ambiguous')

    // A sender that stopped after committing leaves `sending`: later ticks report it, never send it.
    // Age is wall-clock time since the receipt was reserved, never the scheduled slot.
    await db.prepare("UPDATE application_alert_deliveries SET status = 'sending'").run()
    await points(db, ORG_A, at(2))
    expect((await tick(db, at(2), s.fetch)).strandedDeliveries).toBe(0)
    await db
      .prepare('UPDATE application_alert_deliveries SET created_at = created_at - 1260000')
      .run()
    await points(db, ORG_A, at(3))
    expect((await tick(db, at(3), s.fetch)).strandedDeliveries).toBe(1)
    expect(s.calls).toHaveBeenCalledTimes(1)
    expect((await receipts(db))[0]!.status).toBe('ambiguous')
  })

  it('never recovers on missing, zero-coverage or partial telemetry', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1), { http5xx: 10 })
    await tick(db, at(1), s.fetch)
    expect(s.texts[0]).toContain('🔴 Ouvert : réponses HTTP 5xx — 10 sur 100 invocations')

    for (let index = 2; index <= 4; index++) await tick(db, at(index), s.fetch)
    for (let index = 5; index <= 7; index++) {
      await points(db, ORG_A, at(index), { coverage: 0, invocations: 0 })
      await tick(db, at(index), s.fetch)
    }
    for (let index = 8; index <= 13; index++) {
      await points(db, ORG_A, at(index), { coverage: 0.5 })
      await tick(db, at(index), s.fetch)
    }
    expect(s.texts).toHaveLength(1)

    for (let index = 14; index <= 19; index++) {
      await points(db, ORG_A, at(index))
      await tick(db, at(index), s.fetch)
    }
    expect(s.texts).toHaveLength(2)
    expect(s.texts[1]).toContain('✅ Rétabli : réponses HTTP 5xx')
  })

  it('keeps Organizations apart, even for the same fingerprint, service and environment', async () => {
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    await points(db, ORG_B, at(1))
    await recurringException(db, ORG_B, at(1))
    // One occurrence in Organization A stays below the threshold and never joins B's group.
    await exception(db, ORG_A, at(1) - 60_000, FP[0]!)

    await tick(db, at(1), s.fetch)
    expect(s.texts).toHaveLength(1)
    expect(s.texts[0]).toContain('*Incidents applicatifs — Comptoir Test recette*')
    expect(s.texts[0]).toContain(`org ${ORG_B}`)
    expect(s.texts[0]).not.toContain(ORG_A)
    expect((await receipts(db)).map((row) => row.org_id)).toEqual([ORG_B])
  })

  it('composes as an opt-in Cron handler', async () => {
    const db = createDb()
    const s = slack(async () => new Response('busy', { status: 503 }))
    vi.stubGlobal('fetch', s.fetch)
    await scheduledApplicationAlerts({ scheduledTime: T0 }, db, {})
    expect(await db.prepare('SELECT COUNT(*) AS n FROM application_alert_state').first()).toEqual({
      n: 0,
    })

    await points(db, ORG_A, at(1))
    await recurringException(db, ORG_A, at(1))
    const env = {
      APPLICATION_ALERTS_CONFIG: config(),
      APPLICATION_ALERTS_SLACK_TOKEN: crypto.randomUUID(),
      APPLICATION_ALERTS_SLACK_CHANNEL: 'C0FIXTURE01',
    }
    await expect(
      scheduledApplicationAlerts({ scheduledTime: at(1) + 2 * 60_000 }, db, env),
    ).rejects.toThrow('Application alerts delivery failed: Slack did not confirm incidents')
    expect((await receipts(db))[0]!.status).toBe('ambiguous')
  })
})
