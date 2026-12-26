import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigError } from '../config'
import {
  at,
  config,
  createDb,
  exception,
  FP,
  loss,
  ORG_A,
  ORG_B,
  points,
  receipts,
  slack,
  target,
  tick,
} from './application.fixture'
import {
  type AlertsD1Database,
  type ApplicationAlertsCheckpoint,
  type ApplicationAlertsDecisions,
  decideApplicationAlerts,
} from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

const MINUTE = 60_000
const SCOPE_A = { orgId: ORG_A, service: 'atelier-api', environment: 'staging' }

/** Only bounded reads of telemetry: a write or a read of the evaluator's own tables throws. */
function telemetryOnly(db: AlertsD1Database): AlertsD1Database {
  return {
    prepare: (sql) => {
      if (!/^SELECT\b/.test(sql) || /application_alert/.test(sql))
        throw new Error(`Unexpected statement: ${sql}`)
      return db.prepare(sql)
    },
    batch: (statements) => db.batch!(statements),
  }
}

/** The state row as the checkpoint a caller would import from it. */
async function stored(db: AlertsD1Database): Promise<ApplicationAlertsCheckpoint | null> {
  const row = await db
    .prepare('SELECT now_ms, evaluated_until, book_json, scopes_json FROM application_alert_state')
    .first<{ now_ms: number; evaluated_until: number; book_json: string; scopes_json: string }>()
  return (
    row && {
      nowMs: row.now_ms,
      evaluatedUntil: row.evaluated_until,
      book: JSON.parse(row.book_json),
      scopes: JSON.parse(row.scopes_json),
    }
  )
}

function decideAt(
  db: AlertsD1Database,
  end: number,
  checkpoint: ApplicationAlertsCheckpoint | null,
  settings = config(),
) {
  const now = new Date(end + 2 * MINUTE)
  return decideApplicationAlerts(telemetryOnly(db), settings, { now, checkpoint })
}

/**
 * One evaluator run three ways on the same telemetry: dry run, scheduled with Slack, and decided
 * with a checkpoint kept as JSON outside the database. Every step must agree.
 */
function parity(settings: string) {
  const db = createDb()
  const s = slack()
  let saved: string | null = null
  const step = async (end: number): Promise<ApplicationAlertsDecisions> => {
    const dry = await tick(db, end, s.fetch, { config: settings, dryRun: true })
    const run = await tick(db, end, s.fetch, { config: settings })
    const input = saved === null ? null : JSON.parse(saved)
    const decided = await decideAt(db, end, input, settings)
    // The caller's checkpoint is never modified.
    expect(JSON.stringify(input)).toBe(saved ?? 'null')
    const idle = decided.status === 'idle'
    expect([dry.status, run.status]).toEqual(idle ? ['idle', 'idle'] : ['dry-run', 'committed'])
    const identities = (items: readonly { id: string; kind: string; scope: unknown }[]) =>
      items.map(({ id, kind, scope }) => ({ id, kind, scope }))
    for (const other of [dry, run]) {
      expect(identities(decided.decisions)).toEqual(identities(other.deliveries))
      expect(decided.windows).toEqual(other.windows)
      expect(decided.skippedWindows).toBe(other.skippedWindows)
    }
    expect(decided.checkpoint).toEqual(await stored(db))
    if (!idle) expect(degraded(decided)).toEqual(run.degraded.map((scope) => scope.orgId))
    saved = JSON.stringify(decided.checkpoint)
    return decided
  }
  return { db, step }
}

async function recurring(db: AlertsD1Database, orgId: string, end: number, fingerprint = FP[0]!) {
  await exception(db, orgId, end - 4 * MINUTE, fingerprint)
  await exception(db, orgId, end - 3 * MINUTE, fingerprint)
}

/** Organizations whose monitoring the checkpoint marks as degraded. */
const degraded = (result: ApplicationAlertsDecisions) =>
  Object.entries(result.checkpoint.scopes)
    .filter(([, state]) => state.degraded)
    .map(([key]) => key.split('|')[0])

const kinds = (result: ApplicationAlertsDecisions) => result.decisions.map((item) => item.kind)

describe('application decisions: parity with the scheduled evaluator', () => {
  it('opens, continues and recovers an incident, and is idle on a duplicate tick', async () => {
    const { db, step } = parity(config())
    await points(db, ORG_A, at(1), { http5xx: 10 })
    await recurring(db, ORG_A, at(1))
    const opened = await step(at(1))
    expect(opened.transitions.map((item) => [item.kind, item.signal, item.evidence])).toEqual([
      ['opened', 'exception', { status: 'breach', count: 2, invocations: 100 }],
      ['opened', 'http5xx', { status: 'breach', count: 10, invocations: 100 }],
    ])
    expect(opened.decisions).toEqual([
      {
        id: `incidents:${opened.transitions[0]!.id}`,
        kind: 'incidents',
        scope: SCOPE_A,
        transitionIds: opened.transitions.map((item) => item.id),
      },
    ])
    const incident = opened.checkpoint.book.incidents.find(
      (item) => item.id === opened.transitions[0]!.incidentId,
    )
    expect(incident?.exceptions).toMatchObject({ count: 2, errorTypes: ['TypeError'] })

    const duplicate = await step(at(1))
    expect(duplicate).toMatchObject({ status: 'idle', transitions: [], decisions: [] })
    expect(duplicate.checkpoint).toEqual(opened.checkpoint)

    await points(db, ORG_A, at(2), { http5xx: 10 })
    const continued = await step(at(2))
    expect(continued.transitions.map((item) => [item.kind, item.notify])).toContainEqual([
      'continued',
      false,
    ])
    expect(continued.decisions).toEqual([])

    const recovered: string[] = []
    for (let index = 3; index <= 9; index++) {
      await points(db, ORG_A, at(index))
      for (const item of (await step(at(index))).transitions)
        if (item.kind === 'recovered') recovered.push(item.signal)
    }
    expect(recovered.sort()).toEqual(['exception', 'http5xx'])
  })

  it('reports missing, partial and lossy windows and never recovers on them', async () => {
    const { db, step } = parity(config())
    await points(db, ORG_A, at(1), { http5xx: 10 })
    await step(at(1))
    await step(at(2))
    await points(db, ORG_A, at(3), { coverage: 0.5 })
    await step(at(3))
    await points(db, ORG_A, at(4))
    await loss(db, ORG_A, at(4) - MINUTE)
    await step(at(4))
    await points(db, ORG_A, at(10))
    // A single catch-up over windows 5 to 10, with one entry per target and window.
    const late = await step(at(10))
    expect(late.windows).toHaveLength(6)
    expect(late.coverage.map((item) => item.scope.orgId)).toEqual([ORG_A, ORG_B])
    const own = late.coverage[0]!.windows
    expect(own.map((item) => item.series.coverage)).toEqual([
      ...Array(5).fill('missing'),
      'complete',
    ])
    expect(own[5]).toEqual({
      ...late.windows[5],
      series: { coverage: 'complete', invocations: 100, http5xx: 0, failures: 0 },
      exceptions: 'complete',
    })
    expect(late.checkpoint.book.incidents.map((item) => item.status)).toEqual(['open'])

    const partial = await decideAt(db, at(4), null)
    expect(partial.coverage[0]!.windows.slice(-4).map((item) => item.series.coverage)).toEqual([
      'complete',
      'missing',
      'partial',
      'partial',
    ])
  })

  it('skips windows past the catch-up limit and never moves its clock back', async () => {
    const { db, step } = parity(config({ maxCatchUpWindows: 2 }))
    await points(db, ORG_A, at(1))
    await step(at(1))
    const late = await step(at(8))
    expect(late.skippedWindows).toBe(5)
    expect(late.windows.map((item) => item.end)).toEqual(
      [7, 8].map((index) => new Date(at(index)).toISOString()),
    )
    expect((await step(at(3))).status).toBe('idle')
  })

  it('reports a regression once per release pair, with its comparison', async () => {
    const { db, step } = parity(config({ regression: {} }))
    const regressions = []
    for (let index = 1; index <= 24; index++) {
      const release = index <= 12 ? '1.0.0' : '1.1.0'
      await points(db, ORG_A, at(index), {
        invocations: 1000,
        wallMs: index <= 12 ? 40 : 400,
        release,
      })
      for (const item of (await step(at(index))).decisions)
        if (item.kind === 'regression') regressions.push(item)
    }
    expect(regressions).toHaveLength(1)
    expect(regressions[0]).toMatchObject({
      scope: SCOPE_A,
      comparison: {
        status: 'regression',
        releases: { baseline: '1.0.0', candidate: '1.1.0' },
        regressed: ['meanWallMs'],
      },
    })
  })

  it('degrades and restores one saturated scope without touching the other', async () => {
    const { db, step } = parity(
      config({ incidents: { maxIncidentsPerScope: 1, maxRetainedPerScope: 2 } }),
    )
    await points(db, ORG_A, at(1))
    await points(db, ORG_B, at(1))
    for (const fingerprint of FP) await recurring(db, ORG_A, at(1), fingerprint)
    await recurring(db, ORG_B, at(1))
    const saturated = await step(at(1))
    expect(saturated.decisions.map((item) => [item.scope.orgId, item.kind])).toEqual([
      [ORG_A, 'incidents'],
      [ORG_A, 'monitoring-degraded'],
      [ORG_B, 'incidents'],
    ])
    expect(degraded(saturated)).toEqual([ORG_A])
    // A duplicate tick decides nothing and still shows the scope as degraded.
    const duplicate = await step(at(1))
    expect(duplicate.status).toBe('idle')
    expect(degraded(duplicate)).toEqual([ORG_A])
    const own = new Map(saturated.transitions.map((item) => [item.id, item.scope.orgId]))
    for (const item of saturated.decisions)
      for (const id of item.transitionIds) expect(own.get(id)).toBe(item.scope.orgId)

    const later: string[] = []
    for (let index = 2; index <= 9; index++) {
      await points(db, ORG_A, at(index))
      later.push(...kinds(await step(at(index))))
    }
    expect(later.sort()).toEqual(['incidents', 'monitoring-restored'])
  })
})

describe('application decisions: reads only, with a checkpoint owned by the caller', () => {
  it('needs neither the evaluator tables nor a network on first use', async () => {
    const network = vi.fn()
    vi.stubGlobal('fetch', network)
    const db = createDb()
    await db.prepare('DROP TABLE application_alert_deliveries').run()
    await db.prepare('DROP TABLE application_alert_state').run()
    await points(db, ORG_A, at(1), { http5xx: 10 })
    const first = await decideAt(db, at(1), null)
    expect(kinds(first)).toEqual(['incidents'])
    // Nothing was consumed: the same input decides the same thing.
    expect(await decideAt(db, at(1), null)).toEqual(first)
    expect(network).not.toHaveBeenCalled()
  })

  it('takes over an open incident and a degraded scope from the stored state', async () => {
    const settings = config({ incidents: { maxIncidentsPerScope: 1, maxRetainedPerScope: 2 } })
    const db = createDb()
    const s = slack()
    await points(db, ORG_A, at(1))
    for (const fingerprint of FP) await recurring(db, ORG_A, at(1), fingerprint)
    await tick(db, at(1), s.fetch, { config: settings })
    let checkpoint = await stored(db)
    const seen: string[] = []
    for (let index = 2; index <= 9; index++) {
      await points(db, ORG_A, at(index))
      const result = await decideAt(db, at(index), checkpoint, settings)
      seen.push(...result.transitions.filter((item) => item.notify).map((item) => item.kind))
      seen.push(...kinds(result))
      checkpoint = result.checkpoint
    }
    expect(seen.sort()).toEqual(['incidents', 'monitoring-restored', 'recovered'])
  })

  it('never repeats a delivery committed late, once the evaluator is drained before the copy', async () => {
    const settings = config({ regression: {} })
    const db = createDb()
    const s = slack()
    const serve = (index: number, release: string) =>
      points(db, ORG_A, at(index), {
        invocations: 1000,
        wallMs: release === '1.0.0' ? 40 : 400,
        release,
      })
    const copy = async () => ({
      checkpoint: await stored(db),
      handled: new Set((await receipts(db)).map((row) => row.id)),
    })
    for (let index = 1; index <= 12; index++) {
      await serve(index, '1.0.0')
      await tick(db, at(index), s.fetch, { config: settings })
    }
    await serve(13, '1.1.0')

    // The last evaluation started before the cut-off and is held just before its commit.
    let reach = () => {}
    let resume = () => {}
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    let committing = false
    const held: AlertsD1Database = {
      prepare: (sql) => {
        if (sql.startsWith('UPDATE application_alert_state')) committing = true
        return db.prepare(sql)
      },
      batch: async (statements) => {
        if (committing) {
          reach()
          await resumed
        }
        return db.batch!(statements)
      },
    }
    const last = tick(held, at(13), s.fetch, { config: settings })
    await reached
    const early = await copy()
    resume()
    expect((await last).deliveries.map((item) => item.kind)).toEqual(['regression'])
    const drained = await copy()

    // The new caller sees the release rolled back, then deployed again: the same regression id.
    let { checkpoint } = drained
    const returned: string[] = []
    for (let index = 14; index <= 26; index++) {
      await serve(index, index <= 25 ? '1.0.0' : '1.1.0')
      const result = await decideAt(db, at(index), checkpoint, settings)
      returned.push(...result.decisions.map((item) => item.id))
      checkpoint = result.checkpoint
    }
    expect(returned).toEqual([`regression:${ORG_A}|atelier-api|staging:1.0.0:1.1.0`])
    expect(returned.filter((id) => !early.handled.has(id))).toHaveLength(1)
    expect(returned.filter((id) => !drained.handled.has(id))).toEqual([])
  })

  it('drops the incidents and state of an Organization removed from the configuration', async () => {
    const db = createDb()
    await points(db, ORG_A, at(1), { http5xx: 10 })
    await points(db, ORG_B, at(1), { http5xx: 10 })
    const both = await decideAt(db, at(1), null)
    const onlyB = config({ targets: [target(ORG_B, 'Comptoir Test', 'recette')] })
    // As for the scheduled evaluator, a removal takes effect with the next evaluated window.
    const idle = await decideAt(db, at(1), both.checkpoint, onlyB)
    expect(idle).toMatchObject({ status: 'idle', checkpoint: both.checkpoint, decisions: [] })
    const next = await decideAt(db, at(2), idle.checkpoint, onlyB)
    expect(JSON.stringify(next)).toContain(ORG_B)
    expect(JSON.stringify(next)).not.toContain(ORG_A)
  })

  it('refuses an invalid configuration, clock or checkpoint before any read', async () => {
    const db: AlertsD1Database = {
      prepare: () => {
        throw new Error('read')
      },
    }
    const now = new Date(at(1))
    await expect(
      decideApplicationAlerts(db, '{"evaluator":"x"}', { now, checkpoint: null }),
    ).rejects.toThrow(ConfigError)
    await expect(
      decideApplicationAlerts(db, config(), { now: new Date(Number.NaN), checkpoint: null }),
    ).rejects.toThrow(RangeError)
    const valid = {
      nowMs: at(1),
      evaluatedUntil: at(0),
      book: { version: 1, incidents: [] },
      scopes: {},
    }
    for (const change of [
      { nowMs: undefined },
      { evaluatedUntil: undefined },
      { evaluatedUntil: at(0) + 1 },
      { evaluatedUntil: at(2) },
      { book: undefined },
      { book: { version: 2, incidents: [] } },
      { scopes: undefined },
      { scopes: [] },
    ])
      await expect(
        decideApplicationAlerts(db, config(), {
          now,
          checkpoint: { ...valid, ...change } as ApplicationAlertsCheckpoint,
        }),
      ).rejects.toThrow('checkpoint is not valid')
  })

  it('refuses a checkpoint missing any stored field, at any depth', async () => {
    const settings = config({
      regression: {},
      incidents: { maxIncidentsPerScope: 1, maxRetainedPerScope: 2 },
    })
    const db = createDb()
    for (let index = 1; index <= 24; index++) {
      const [release, wallMs] = index <= 12 ? ['1.0.0', 40] : ['1.1.0', 400]
      await points(db, ORG_A, at(index), { invocations: 1000, wallMs, release })
    }
    for (const fingerprint of FP) await recurring(db, ORG_A, at(24), fingerprint)
    const first = await decideAt(db, at(12), null, settings)
    const { checkpoint } = await decideAt(db, at(24), first.checkpoint, settings)
    expect(checkpoint.book.incidents[0]?.exceptions).not.toBeNull()
    expect(checkpoint.scopes[`${ORG_A}|atelier-api|staging`]).toMatchObject({
      degraded: true,
      regression: { from: '1.0.0', to: '1.1.0' },
    })

    const paths: string[][] = []
    const walk = (value: unknown, path: string[]) => {
      if (value === null || typeof value !== 'object') return
      for (const [key, child] of Object.entries(value)) {
        // An array may have fewer items, and a scope without state starts afresh.
        if (!(Array.isArray(value) || path.at(-1) === 'scopes')) paths.push([...path, key])
        walk(child, [...path, key])
      }
    }
    walk(checkpoint, [])
    expect(paths.length).toBeGreaterThan(40)
    await decideAt(db, at(24), checkpoint, settings)
    for (const path of paths) {
      const broken = structuredClone(checkpoint)
      let parent = broken as unknown as Record<string, unknown>
      for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>
      delete parent[path.at(-1)!]
      await expect(decideAt(db, at(24), broken, settings), path.join('.')).rejects.toThrow(
        'checkpoint is not valid',
      )
    }
  })
})
