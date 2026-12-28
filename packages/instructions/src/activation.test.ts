/** ADR-0032 D6: tested activation and rollback, standalone and planned, on fresh and upgraded stores. */
import { executeD1Batch, type KitD1Statement, prepareD1BatchAssertion } from '@kit/db'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import {
  activateInstructionRevision,
  interpretActivateInstructionRevisionResults,
  planActivateInstructionRevision,
  readInstructionSelection,
} from './repos'
import { day, freezeDay } from './test/frozen-day'
import { edit, faultyD1, scriptedInference, tryRevision } from './test/inference'
import { activate, rows, selectionOf, tested } from './test/selection'
import { orgA, orgATitle, orgB, type Store, stores } from './test/stores'

freezeDay()

const input = (revisionId: string, expectedVersion: number) => ({
  scope: orgA,
  revisionId,
  expectedVersion,
  actorId: 'actor-1',
})

function withEvents(store: Store) {
  store.sqlite.exec(
    'CREATE TABLE app_instruction_events (id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, version INTEGER NOT NULL)',
  )
  return (id: string, revisionId: string, version: number) =>
    store.d1
      .prepare(
        'INSERT INTO app_instruction_events (id, revision_id, version) SELECT ?, ?, ? WHERE changes() = 1',
      )
      .bind(id, revisionId, version)
}

function events(store: Store) {
  return store.sqlite.prepare('SELECT * FROM app_instruction_events ORDER BY id').all()
}

describe.each(stores)('activation on a %s store', (_, open) => {
  it('activates only tested revisions of the exact scope, under compare-and-set', async () => {
    const store = open()
    expect(await readInstructionSelection(store.d1, { scope: orgA })).toEqual({
      ok: true,
      selection: { version: 0, activeRevisionId: null, actorId: null, activatedAt: null },
    })
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const untested = await edit(store, orgA, r1, 'marker-untested')
    // Evidence of another Organization or Automation never counts here.
    const other = await tested(store, orgB, null, 'marker-org-b')
    const title = await tested(store, orgATitle, null, 'marker-title')
    for (const revisionId of [other, title, 'revision-absent'])
      expect(await activate(store, orgA, revisionId, 0)).toEqual({
        ok: false,
        reason: 'revision-not-found',
      })
    // A success flag or evidence in the request is not read.
    const flagged = { ...input(untested, 0), tested: true, outcome: 'succeeded', evidence: r1 }
    expect(await activateInstructionRevision(store.d1, flagged)).toEqual({
      ok: false,
      reason: 'revision-not-tested',
    })
    expect(await selectionOf(store, orgA)).toEqual({ version: 0, active: null })
    expect(rows(store, 'selections')).toEqual([])

    vi.setSystemTime(day + 1_000)
    expect(await activate(store, orgA, r1, 0)).toEqual({ ok: true, revisionId: r1, version: 1 })
    expect(await readInstructionSelection(store.d1, { scope: orgA })).toEqual({
      ok: true,
      selection: { version: 1, activeRevisionId: r1, actorId: 'actor-1', activatedAt: day + 1_000 },
    })
    // Other scopes keep their own selection.
    for (const scope of [orgB, orgATitle])
      expect(await selectionOf(store, scope)).toEqual({ version: 0, active: null })
  })

  it('reports the first failed condition in table order', async () => {
    const store = open()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    const untested = await edit(store, orgA, r2, 'marker-untested')
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ ok: true, version: 1 })
    // Absent beats untested and stale; untested beats stale; stale beats already active.
    expect(await activate(store, orgA, 'revision-absent', 7)).toEqual({
      ok: false,
      reason: 'revision-not-found',
    })
    expect(await activate(store, orgA, untested, 7)).toEqual({
      ok: false,
      reason: 'revision-not-tested',
    })
    expect(await activate(store, orgA, r1, 0)).toEqual({ ok: false, reason: 'selection-conflict' })
    expect(await activate(store, orgA, r2, 2)).toEqual({ ok: false, reason: 'selection-conflict' })
    expect(await activate(store, orgA, r1, 1)).toEqual({ ok: false, reason: 'already-active' })
    expect(await selectionOf(store, orgA)).toEqual({ version: 1, active: r1 })
  })

  it('never accepts failed or unfinished trials as evidence', async () => {
    const store = open()
    const r1 = await edit(store, orgA, null, 'marker-r1')
    const failed = await tryRevision(store, {
      scope: orgA,
      revisionId: r1,
      ai: scriptedInference([{ status: 429 }]),
    })
    expect(failed).toMatchObject({ outcome: 'failed', failure: 'budget-refused' })
    const lost = faultyD1(store, (statements) =>
      statements.some((text) => text.startsWith('UPDATE kit_instruction_trials'))
        ? 'rollback'
        : undefined,
    )
    await expect(
      tryRevision(store, {
        db: lost,
        scope: orgA,
        revisionId: r1,
        ai: scriptedInference([{ text: 'marker-output-valid', tokens: 10 }]),
      }),
    ).rejects.toMatchObject({ code: 'TRIAL_UNCONFIRMED' })
    expect(await activate(store, orgA, r1, 0)).toEqual({ ok: false, reason: 'revision-not-tested' })
    expect(rows(store, 'selections')).toEqual([])
  })

  it('refuses a request prepared before a switch away and back; one of two racers commits', async () => {
    const store = open()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    const r3 = await tested(store, orgA, r2, 'marker-r3')
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ version: 1 })
    // A request displayed at version 1, then a switch to r2 and a rollback to r1.
    const displayed = planActivateInstructionRevision(store.d1, input(r3, 1))
    expect(await activate(store, orgA, r2, 1)).toMatchObject({ version: 2 })
    expect(await activate(store, orgA, r1, 2)).toMatchObject({ version: 3 })
    expect(await selectionOf(store, orgA)).toEqual({ version: 3, active: r1 })
    expect(
      interpretActivateInstructionRevisionResults(
        displayed,
        await executeD1Batch(store.d1, [...displayed.statements]),
      ),
    ).toEqual({ ok: false, reason: 'selection-conflict' })
    expect(await activate(store, orgA, r3, 1)).toEqual({ ok: false, reason: 'selection-conflict' })

    const raced = await Promise.all([activate(store, orgA, r2, 3), activate(store, orgA, r3, 3)])
    expect(raced.filter((result) => result.ok)).toHaveLength(1)
    expect(raced.filter((result) => !result.ok)).toEqual([
      { ok: false, reason: 'selection-conflict' },
    ])
    const winner = raced.find((result) => result.ok)
    expect(await selectionOf(store, orgA)).toEqual({
      version: 4,
      active: winner?.ok ? winner.revisionId : null,
    })
  })

  it('commits exactly one App event with the activation, none on refusal, and rolls back on failure', async () => {
    const store = open()
    const event = withEvents(store)
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    const untested = await edit(store, orgA, r2, 'marker-untested')

    const plan = planActivateInstructionRevision(store.d1, input(r1, 0))
    const stale = planActivateInstructionRevision(store.d1, input(r2, 0))
    expect(plan).toMatchObject({
      ok: true,
      revisionId: r1,
      selectionVersion: 1,
      activatedWhen: 'changes() = 1',
    })
    expect(plan.statements).toHaveLength(2)
    const run = async (
      planned: typeof plan,
      id: string,
      before: readonly KitD1Statement[] = [],
    ) => {
      const results = await executeD1Batch(store.d1, [
        ...before,
        ...planned.statements,
        event(id, planned.revisionId, planned.selectionVersion),
      ])
      return interpretActivateInstructionRevisionResults(
        planned,
        results.slice(before.length, before.length + planned.statements.length),
      )
    }
    expect(await run(plan, 'event-1')).toEqual({ ok: true, revisionId: r1, version: 1 })
    expect(events(store)).toEqual([{ id: 'event-1', revision_id: r1, version: 1 }])
    // Stale and refused activations write nothing, App event included.
    expect(await run(stale, 'event-stale')).toEqual({ ok: false, reason: 'selection-conflict' })
    expect(
      await run(planActivateInstructionRevision(store.d1, input(untested, 1)), 'event-untested'),
    ).toEqual({ ok: false, reason: 'revision-not-tested' })
    expect(
      await run(planActivateInstructionRevision(store.d1, input(r1, 1)), 'event-active'),
    ).toEqual({ ok: false, reason: 'already-active' })
    expect(events(store)).toHaveLength(1)
    // A failing App event rolls the activation back; so does it for a rollback.
    await expect(
      run(planActivateInstructionRevision(store.d1, input(r2, 1)), 'event-1'),
    ).rejects.toThrow()
    expect(await selectionOf(store, orgA)).toEqual({ version: 1, active: r1 })
    expect(await run(planActivateInstructionRevision(store.d1, input(r2, 1)), 'event-2')).toEqual({
      ok: true,
      revisionId: r2,
      version: 2,
    })
    await expect(
      run(planActivateInstructionRevision(store.d1, input(r1, 2)), 'event-2'),
    ).rejects.toThrow()
    expect(await selectionOf(store, orgA)).toEqual({ version: 2, active: r2 })
    expect(await run(planActivateInstructionRevision(store.d1, input(r1, 2)), 'event-3')).toEqual({
      ok: true,
      revisionId: r1,
      version: 3,
    })
    expect(events(store)).toEqual([
      { id: 'event-1', revision_id: r1, version: 1 },
      { id: 'event-2', revision_id: r2, version: 2 },
      { id: 'event-3', revision_id: r1, version: 3 },
    ])
  })

  it('cancels a permitted activation or rollback whose grant is revoked before commit', async () => {
    const store = open()
    store.sqlite.exec(
      "CREATE TABLE app_grants (org_id TEXT, actor_id TEXT); INSERT INTO app_grants VALUES ('org-a', 'actor-1')",
    )
    const guard = () =>
      prepareD1BatchAssertion(
        store.d1,
        sql`NOT EXISTS (SELECT 1 FROM app_grants WHERE org_id = ${'org-a'} AND actor_id = ${'actor-1'})`,
      )
    const revoke = () => store.sqlite.prepare('DELETE FROM app_grants').run()
    const grant = () =>
      store.sqlite.prepare("INSERT INTO app_grants VALUES ('org-a', 'actor-1')").run()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const r2 = await tested(store, orgA, r1, 'marker-r2')

    const precondition = guard()
    const first = planActivateInstructionRevision(store.d1, { ...input(r1, 0), precondition })
    expect(first.statements[0]).toBe(precondition)
    expect(first.statements).toHaveLength(3)
    revoke()
    await expect(executeD1Batch(store.d1, [...first.statements])).rejects.toThrow()
    expect(rows(store, 'selections')).toEqual([])
    grant()
    expect(await activate(store, orgA, r1, 0, { precondition: guard() })).toMatchObject({
      version: 1,
    })
    expect(await activate(store, orgA, r2, 1, { precondition: guard() })).toMatchObject({
      version: 2,
    })
    // Rollback to r1 was permitted at planning, then the grant is revoked before commit.
    const rollback = guard()
    revoke()
    await expect(activate(store, orgA, r1, 2, { precondition: rollback })).rejects.toThrow()
    expect(await selectionOf(store, orgA)).toEqual({ version: 2, active: r2 })
    grant()
    expect(await activate(store, orgA, r1, 2, { precondition: guard() })).toEqual({
      ok: true,
      revisionId: r1,
      version: 3,
    })
  })

  it('throws on malformed input, misfit results and storage failures, never refusing', async () => {
    const store = open()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    for (const bad of [
      { ...input(r1, 0), scope: { ...orgA, organizationId: '' } },
      { ...input(r1, 0), scope: { ...orgA, automationKey: 'Bad' } },
      { ...input(r1, -1) },
      { ...input(r1, 1.5) },
      { ...input(r1, Number.MAX_SAFE_INTEGER) },
      { ...input('bad\0id', 0) },
      { ...input(r1, 0), actorId: '' },
      { ...input(r1, 0), precondition: 'SELECT 1' },
    ]) {
      expect(() => planActivateInstructionRevision(store.d1, bad as never)).toThrowError(
        expect.objectContaining({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' }),
      )
      await expect(activateInstructionRevision(store.d1, bad as never)).rejects.toMatchObject({
        code: 'INPUT_INVALID',
      })
    }
    await expect(
      readInstructionSelection(store.d1, { scope: { ...orgA, organizationId: '' } }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' })

    const plan = planActivateInstructionRevision(store.d1, input(r1, 0))
    const results = await executeD1Batch(store.d1, [...plan.statements])
    const misfit = (slice: unknown[]) => () =>
      interpretActivateInstructionRevisionResults(plan, slice)
    for (const slice of [
      [],
      results.slice(1),
      [results[1], results[0]],
      [{ results: [] }, results[1]],
      [results[0], { results: [{ revision_id: 'other-id', version: 1 }] }],
      [results[0], { results: [{ revision_id: r1, version: 2 }] }],
      [{ results: [{ found: 1, tested: 1, version: 0, active: 0 }] }, { results: [] }],
      [{ results: [{ found: 0, tested: 1, version: 0, active: 0 }] }, results[1]],
    ])
      expect(misfit(slice)).toThrowError(
        expect.objectContaining({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' }),
      )

    // A lost acknowledgement after commit: the retry conflicts, and the read tells the outcome.
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    const lost = faultyD1(store, () => 'lose-ack')
    await expect(activate(store, orgA, r2, 1, { db: lost })).rejects.toThrow('marker-ack-lost')
    expect(await activate(store, orgA, r2, 1)).toEqual({ ok: false, reason: 'selection-conflict' })
    expect(await selectionOf(store, orgA)).toEqual({ version: 2, active: r2 })
    const rejected = faultyD1(store, () => 'rollback')
    await expect(activate(store, orgA, r1, 2, { db: rejected })).rejects.toThrow(
      'marker-batch-rolled-back',
    )
    expect(await selectionOf(store, orgA)).toEqual({ version: 2, active: r2 })
  })
})
