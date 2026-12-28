import { type KitD1Database, prepareD1BatchAssertion } from '@kit/db'
import { complete } from '@kit/infer'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { listInstructionTrials, readInstructionTrial, runInstructionTrial } from './repos'
import { freezeDay } from './test/frozen-day'
import {
  edit,
  exhausted,
  faultyD1,
  inferConfig,
  invalid,
  isReservation,
  noMarker,
  type Reply,
  scriptedInference,
  spend,
  trialRows,
  tryRevision,
  unconfirmed,
  valid,
} from './test/inference'
import { activate, rows } from './test/selection'
import {
  fixtureDefinitions,
  orgA,
  type Store,
  stores,
  storeWithoutInstructions,
} from './test/stores'

vi.mock(import('@kit/infer'), async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, complete: vi.fn(actual.complete) }
})

freezeDay()

async function revisionOf(store: Store) {
  return edit(store, orgA, null, 'marker-r1')
}

async function storedTrial(store: Store, trialId: string) {
  const read = await readInstructionTrial(store.d1, { scope: orgA, trialId })
  if (!read.ok) throw new Error('expected a stored trial')
  return read.trial
}

describe.each(stores)('trial contract on a %s store', (_, open) => {
  it('bounds each attempt by the remaining total and the source Profile only', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    const ai = scriptedInference([invalid(200), { text: 'marker-output-valid', tokens: 30 }])
    const result = await tryRevision(store, { scope: orgA, revisionId, ai })
    expect(result).toMatchObject({ ok: true, outcome: 'succeeded' })
    expect(ai.calls.map((call) => [call.model, call.inputs.max_tokens])).toEqual([
      ['dynamic/trial', 64],
      ['dynamic/trial', 56],
    ])
    for (const call of ai.calls)
      expect(call.options.gateway).toEqual({ id: 'gateway-synthetic', collectLog: false })
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({ attempts: 2, tokens: 230 })

    const spent = scriptedInference([invalid(256), valid()])
    expect(await tryRevision(store, { scope: orgA, revisionId, ai: spent })).toMatchObject({
      outcome: 'failed',
      failure: 'output-invalid',
    })
    expect(spent.calls).toHaveLength(1)
  })

  const timeout = Object.assign(new Error('marker-timeout'), { name: 'TimeoutError' })
  const malformed = () => new Response('marker-not-json', { status: 200 })
  const cases: [string, Reply[], Record<string, unknown>, number][] = [
    ['two invalid outputs', [invalid(), invalid()], { failure: 'output-invalid' }, 2],
    [
      'two gateway failures',
      [{ status: 504 }, { status: 500 }],
      { failure: 'inference-failed' },
      2,
    ],
    ['a timeout, then a valid output', [{ error: timeout }, valid()], { outcome: 'succeeded' }, 2],
    [
      'a malformed answer, before any other',
      [{ response: malformed }, valid()],
      { failure: 'inference-failed' },
      1,
    ],
    [
      'an invalid output, then a 429',
      [invalid(), { status: 429 }],
      { failure: 'budget-refused' },
      2,
    ],
  ]
  it.each(cases)('ends %s within the attempts', async (_, replies, expected, calls) => {
    const store = open()
    const revisionId = await revisionOf(store)
    const ai = scriptedInference(replies)
    const result = await tryRevision(store, { scope: orgA, revisionId, ai })
    expect(result).toMatchObject({ ok: true, ...expected })
    expect(ai.calls).toHaveLength(calls)
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({ attempts: calls })
    // Only a success's own preview carries content.
    noMarker(result.outcome === 'failed' ? result : result.trialId, trialRows(store))
  })

  it('records inference-failed after one attempt when a 200 read fails after emitting 250 tokens', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    let pulls = 0
    const cutOff = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({
                  choices: [{ message: { content: 'marker-output-valid' } }],
                  usage: { total_tokens: 250 },
                }),
              ),
            )
          },
          pull(controller) {
            pulls += 1
            controller.error(Object.assign(new Error('marker-read'), { name: 'AbortError' }))
          },
        }),
        { status: 200 },
      )
    // 250 is under the 256 ceiling; the unused second reply is the accepted 10. A retry would succeed.
    const ai = scriptedInference([{ response: cutOff }, valid()])
    const result = await tryRevision(store, { scope: orgA, revisionId, ai })
    expect(pulls).toBe(1)
    expect(ai.calls).toHaveLength(1)
    expect(result).toMatchObject({ ok: true, outcome: 'failed', failure: 'inference-failed' })
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({
      outcome: 'failed',
      failure: 'inference-failed',
      attempts: 1,
      tokens: 0,
      ceiling: { totalTokens: 256 },
    })
    expect(await activate(store, orgA, revisionId, 0)).toEqual({
      ok: false,
      reason: 'revision-not-tested',
    })
    expect(rows(store, 'selections')).toEqual([])
    noMarker(result, trialRows(store))
  })

  it('never records success after an answer whose reported usage the Kit cannot read', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    const unusable = () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: null } }], usage: { total_tokens: 257 } }),
        { status: 200 },
      )
    const ai = scriptedInference([{ response: unusable }, valid()])
    const validate = vi.fn(() => ({ valid: true, preview: { summary: 'marker-preview' } }) as const)
    const result = await tryRevision(store, { scope: orgA, revisionId, ai, validate })
    expect(result).toMatchObject({ ok: true, outcome: 'failed', failure: 'inference-failed' })
    expect(ai.calls).toHaveLength(1)
    expect(validate).not.toHaveBeenCalled()
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({
      outcome: 'failed',
      attempts: 1,
    })
  })

  it('keeps a reservation whose acknowledgement is lost as charged and unfinished', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    const db = faultyD1(store, (sql) => (isReservation(sql) ? 'lose-ack' : undefined))
    const ai = scriptedInference([valid()])
    const trialId = await unconfirmed(tryRevision(store, { db, scope: orgA, revisionId, ai }))
    expect(ai.calls).toHaveLength(0)
    expect(await storedTrial(store, trialId)).toMatchObject({
      outcome: 'unfinished',
      attempts: null,
    })
    await spend(store, revisionId, 4)
    await exhausted(store, revisionId)
  })

  it('treats a validator answer of another shape as a validator error', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    const ai = scriptedInference([valid()])
    const result = await tryRevision(store, {
      scope: orgA,
      revisionId,
      ai,
      validate: () => ({ verdict: 'marker-yes' }) as never,
    })
    expect(result).toMatchObject({ outcome: 'failed', failure: 'validator-error' })
    noMarker(result)
  })

  it('keeps an unexpected failure after reservation as a charged, unfinished trial', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    const ai = scriptedInference([valid()])
    const boundary = vi.mocked(complete).mockClear()
    boundary.mockRejectedValueOnce(new Error('marker-unknown'))
    try {
      const trialId = await unconfirmed(tryRevision(store, { scope: orgA, revisionId, ai }))
      expect(boundary).toHaveBeenCalledTimes(1)
      expect(await storedTrial(store, trialId)).toMatchObject({
        outcome: 'unfinished',
        attempts: null,
      })
      noMarker(trialRows(store))
    } finally {
      boundary.mockReset()
    }
    await spend(store, revisionId, 4)
    await exhausted(store, revisionId)
  })

  it('charges a trial to the UTC day of its reservation, whenever it ends', async () => {
    const store = open()
    const revisionId = await revisionOf(store)
    await spend(store, revisionId, 4)
    vi.setSystemTime(Date.parse('2026-03-10T23:59:59.990Z'))
    const ai = scriptedInference([valid()], () => {
      vi.setSystemTime(Date.parse('2026-03-11T00:00:00.010Z'))
    })
    const result = await tryRevision(store, { scope: orgA, revisionId, ai })
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({
      day: '2026-03-10',
      reservedAt: Date.parse('2026-03-10T23:59:59.990Z'),
      finishedAt: Date.parse('2026-03-11T00:00:00.010Z'),
      outcome: 'succeeded',
    })
    await spend(store, revisionId, 5)
    await exhausted(store, revisionId)
  })

  it('refuses a Profile or server config the connector refuses, before reads or calls', async () => {
    const store = storeWithoutInstructions()
    const ai = scriptedInference([valid()])
    const configs = [
      { gatewayId: 'gateway-synthetic', profiles: [{ name: 'larger', collectLog: false }] },
      {
        gatewayId: 'gateway-synthetic',
        profiles: [
          { name: 'trial', collectLog: false },
          { name: 'trial', collectLog: true },
        ],
      },
      { gatewayId: 'bad gateway', profiles: inferConfig.profiles },
      { gatewayId: 'gateway-synthetic', profiles: [{ name: 'trial', collectLog: 'no' }] },
      { profiles: [{ name: 'trial', collectLog: true }] },
      { gatewayId: 'gateway-synthetic', profiles: [...inferConfig.profiles, { collectLog: true }] },
      { gatewayId: 'gateway-synthetic', profiles: [...inferConfig.profiles, null] },
      { gatewayId: 'gateway-synthetic', profiles: 'trial' },
    ]
    for (const config of configs)
      await expect(
        runInstructionTrial(
          { db: store.d1, ai, inferConfig: config as never },
          {
            scope: orgA,
            revisionId: 'revision-1',
            input: null,
            buildPrompt: () => 'marker-prompt',
            validate: () => ({ valid: false }),
            actorId: 'actor-1',
            definitions: fixtureDefinitions(),
          },
        ),
      ).rejects.toMatchObject({ code: 'DEFINITION_INVALID', message: 'DEFINITION_INVALID' })
    expect(ai.calls).toHaveLength(0)
  })
})

describe.each(stores)('reservation precondition on a %s store', (_, open) => {
  function withGrants() {
    const store = open()
    store.sqlite.exec('CREATE TABLE app_grants (org_id TEXT NOT NULL, actor_id TEXT NOT NULL)')
    store.sqlite.prepare('INSERT INTO app_grants VALUES (?, ?)').run('org-a', 'actor-1')
    const guard = (db: KitD1Database = store.d1) =>
      prepareD1BatchAssertion(
        db,
        sql`NOT EXISTS (SELECT 1 FROM app_grants WHERE org_id = ${'org-a'} AND actor_id = ${'actor-1'})`,
      )
    const revoke = () => store.sqlite.prepare('DELETE FROM app_grants').run()
    const grants = () => store.sqlite.prepare('SELECT * FROM app_grants').all()
    return { store, guard, revoke, grants }
  }

  it('runs first in the reservation batch and, on abort, charges and calls nothing', async () => {
    const { store, guard, revoke, grants } = withGrants()
    const revisionId = await revisionOf(store)
    const batches: string[][] = []
    const db = faultyD1(store, (statements) => {
      batches.push([...statements])
    })
    const precondition = guard(db)
    const ai = scriptedInference([valid()])
    expect(
      await tryRevision(store, { db, scope: orgA, revisionId, ai, precondition }),
    ).toMatchObject({ outcome: 'succeeded' })
    expect(batches[0]?.[0]).toMatch(/^SELECT CASE WHEN/)
    expect(batches[0]?.[1]).toMatch(/^INSERT INTO kit_instruction_trials/)
    expect(grants()).toEqual([{ org_id: 'org-a', actor_id: 'actor-1' }])

    revoke()
    const rows = trialRows(store).length
    const refused = scriptedInference([valid()])
    const trialId = await unconfirmed(
      tryRevision(store, { scope: orgA, revisionId, ai: refused, precondition: guard() }),
    )
    expect(await readInstructionTrial(store.d1, { scope: orgA, trialId })).toEqual({
      ok: false,
      reason: 'trial-not-found',
    })
    expect(refused.calls).toHaveLength(0)
    expect(trialRows(store)).toHaveLength(rows)
    await spend(store, revisionId, 4)
    await exhausted(store, revisionId)
  })

  it('keeps the quota refusal and never re-checks the App after the charge', async () => {
    const { store, guard, revoke, grants } = withGrants()
    const revisionId = await revisionOf(store)
    const ai = scriptedInference([valid()], () => {
      revoke()
    })
    const result = await tryRevision(store, { scope: orgA, revisionId, ai, precondition: guard() })
    expect(result).toMatchObject({ ok: true, outcome: 'succeeded' })
    if (!result.ok) throw new Error('expected trial')
    expect(await storedTrial(store, result.trialId)).toMatchObject({ outcome: 'succeeded' })
    expect(grants()).toEqual([])
    store.sqlite.prepare('INSERT INTO app_grants VALUES (?, ?)').run('org-a', 'actor-1')
    await spend(store, revisionId, 4)
    const late = scriptedInference([valid()])
    expect(
      await tryRevision(store, { scope: orgA, revisionId, ai: late, precondition: guard() }),
    ).toEqual({ ok: false, reason: 'trial-quota-exhausted' })
    expect(late.calls).toHaveLength(0)
    expect((await listInstructionTrials(store.d1, { scope: orgA })).page.items).toHaveLength(5)
  })
})
