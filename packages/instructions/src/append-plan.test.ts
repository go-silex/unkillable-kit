import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  appendInstructionRevision,
  interpretAppendInstructionRevisionResults,
  listInstructionRevisions,
  planAppendInstructionRevision,
} from './repos'
import { fixtureDefinitions, orgA, revisionCount, stores } from './test/stores'

const definitions = fixtureDefinitions()
const input = (expectedHeadId: string | null) => ({
  scope: orgA,
  expectedHeadId,
  revision: { origin: 'edit' as const, content: 'marker-batch' },
  actorId: 'actor-1',
  definitions,
})

describe.each(stores)('composed app batches on %s store', (_, open) => {
  it('gates the adjacent app write on a successful append and refuses stale plans', async () => {
    const store = open()
    store.sqlite.exec(
      'CREATE TABLE app_instruction_events (id TEXT PRIMARY KEY, revision_id TEXT NOT NULL)',
    )
    const plan = planAppendInstructionRevision(store.d1, input(null))
    const stale = planAppendInstructionRevision(store.d1, input(null))
    if (!(plan.ok && stale.ok)) throw new Error('expected plans')
    expect(plan.appendedWhen).toBe('changes() = 1')
    // Only the bound statements hold the content (README, ADR-0032 D3).
    const { statements: _, ...fields } = plan
    expect(JSON.stringify(fields)).not.toContain('marker-')
    const event = (id: string, revisionId: string) =>
      store.d1
        .prepare(
          'INSERT INTO app_instruction_events (id, revision_id) SELECT ?, ? WHERE changes() = 1',
        )
        .bind(id, revisionId)
    const results = await executeD1Batch(store.d1, [
      ...plan.statements,
      event('event-1', plan.revisionId),
    ])
    const interpreted = interpretAppendInstructionRevisionResults(
      plan,
      results.slice(0, plan.statements.length),
    )
    expect(interpreted).toMatchObject({ ok: true, revision: { id: plan.revisionId, sequence: 1 } })
    expect(JSON.stringify(interpreted)).not.toContain('marker-')
    expect(store.sqlite.prepare('SELECT * FROM app_instruction_events').all()).toEqual([
      { id: 'event-1', revision_id: plan.revisionId },
    ])
    const staleResults = await executeD1Batch(store.d1, [
      ...stale.statements,
      event('event-2', stale.revisionId),
    ])
    expect(
      interpretAppendInstructionRevisionResults(
        stale,
        staleResults.slice(0, stale.statements.length),
      ),
    ).toEqual({ ok: false, reason: 'head-conflict' })
    expect(store.sqlite.prepare('SELECT * FROM app_instruction_events').all()).toEqual([
      { id: 'event-1', revision_id: plan.revisionId },
    ])
    expect(() => interpretAppendInstructionRevisionResults(plan, [])).toThrowError(
      expect.objectContaining({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' }),
    )
    const slot = results[0] as { results: Record<string, unknown>[] }
    expect(() =>
      interpretAppendInstructionRevisionResults(plan, [
        { ...slot, results: [{ ...slot.results[0], id: 'other-id' }] },
      ]),
    ).toThrowError(expect.objectContaining({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' }))
    const invalid = planAppendInstructionRevision(store.d1, {
      ...input(plan.revisionId),
      revision: { origin: 'edit', content: '' },
    })
    expect(invalid).toEqual({ ok: false, reason: 'content-invalid' })
    expect(JSON.stringify(invalid)).not.toContain('marker-')
    const standalone = await appendInstructionRevision(store.d1, input(plan.revisionId))
    expect(standalone).toMatchObject({
      ok: true,
      revision: { sequence: 2, parentId: plan.revisionId },
    })
    expect(await appendInstructionRevision(store.d1, input(null))).toEqual({
      ok: false,
      reason: 'head-conflict',
    })
  })

  it('rolls back the append when the app write fails', async () => {
    const store = open()
    store.sqlite.exec(
      "CREATE TABLE app_instruction_events (id TEXT PRIMARY KEY, revision_id TEXT NOT NULL); INSERT INTO app_instruction_events VALUES ('event-1', 'prior')",
    )
    const plan = planAppendInstructionRevision(store.d1, input(null))
    if (!plan.ok) throw new Error('expected plan')
    const app = store.d1
      .prepare('INSERT INTO app_instruction_events SELECT ?, ? WHERE changes() = 1')
      .bind('event-1', plan.revisionId)
    await expect(executeD1Batch(store.d1, [...plan.statements, app])).rejects.toThrow()
    expect(revisionCount(store)).toBe(0)
    expect(store.sqlite.prepare('SELECT * FROM app_instruction_events').all()).toEqual([
      { id: 'event-1', revision_id: 'prior' },
    ])
  })

  it('checks a grant within the same batch, including revocation after authorization', async () => {
    const store = open()
    store.sqlite.exec(
      "CREATE TABLE app_grants (org_id TEXT, actor_id TEXT); INSERT INTO app_grants VALUES ('org-a', 'actor-1')",
    )
    const guard = () =>
      prepareD1BatchAssertion(
        store.d1,
        sql`NOT EXISTS (SELECT 1 FROM app_grants WHERE org_id = ${'org-a'} AND actor_id = ${'actor-1'})`,
      )
    const assertion = guard()
    const plan = planAppendInstructionRevision(store.d1, {
      ...input(null),
      precondition: assertion,
    })
    if (!plan.ok) throw new Error('expected plan')
    expect(plan.statements[0]).toBe(assertion)
    const result = interpretAppendInstructionRevisionResults(
      plan,
      await executeD1Batch(store.d1, [...plan.statements]),
    )
    if (!result.ok) throw new Error('expected append')
    store.sqlite
      .prepare('DELETE FROM app_grants WHERE org_id = ? AND actor_id = ?')
      .run('org-a', 'actor-1')
    await expect(
      appendInstructionRevision(store.d1, { ...input(result.revision.id), precondition: guard() }),
    ).rejects.toThrow()
    expect(revisionCount(store)).toBe(1)
    expect((await listInstructionRevisions(store.d1, { scope: orgA })).headId).toBe(
      result.revision.id,
    )
    store.sqlite.prepare('INSERT INTO app_grants VALUES (?, ?)').run('org-a', 'actor-1')
    expect(
      await appendInstructionRevision(store.d1, {
        ...input(result.revision.id),
        precondition: guard(),
      }),
    ).toMatchObject({ ok: true, revision: { sequence: 2 } })
  })
})
