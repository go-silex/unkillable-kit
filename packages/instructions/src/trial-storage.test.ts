import { createDb } from '@kit/db'
import { getTableConfig } from 'drizzle-orm/sqlite-core'
import { describe, expect, it, vi } from 'vitest'
import { kitInstructionTrials } from './drizzle-schema'
import { listInstructionTrials, readInstructionTrial, runInstructionTrial } from './repos'
import { day, freezeDay } from './test/frozen-day'
import {
  edit,
  inferConfig,
  noMarker,
  scriptedInference,
  spend,
  trialRows,
  tryRevision,
  unconfirmed,
  valid,
} from './test/inference'
import {
  applyTrials,
  fixtureDefinitions,
  orgA,
  stores,
  storeWithHistoryOnly,
  storeWithoutInstructions,
} from './test/stores'

freezeDay()

const trialInput = {
  scope: orgA,
  revisionId: 'revision-1',
  input: 'marker-input',
  buildPrompt: () => 'marker-prompt',
  validate: () => ({ valid: false }) as const,
  actorId: 'actor-1',
  definitions: fixtureDefinitions(),
}

describe.each(stores)('trial input and storage on a %s store', (_, open) => {
  it('rejects malformed input and dependencies before any read or call', async () => {
    const { d1 } = storeWithoutInstructions()
    const ai = scriptedInference([valid()])
    const deps = { db: d1, ai, inferConfig }
    const invalid: [object, object][] = [
      [deps, { ...trialInput, scope: { ...orgA, organizationId: '' } }],
      [deps, { ...trialInput, scope: { ...orgA, automationKey: 'Bad' } }],
      [deps, { ...trialInput, revisionId: 'bad\0id' }],
      [deps, { ...trialInput, actorId: 'a'.repeat(257) }],
      [deps, { ...trialInput, buildPrompt: 'marker-prompt' }],
      [deps, { ...trialInput, validate: undefined }],
      [deps, { ...trialInput, precondition: 'SELECT 1' }],
      [{ ...deps, ai: {} }, trialInput],
      [{ ...deps, db: null }, trialInput],
      [{ ...deps, inferConfig: undefined }, trialInput],
    ]
    for (const [badDeps, badInput] of invalid)
      await expect(runInstructionTrial(badDeps as never, badInput as never)).rejects.toMatchObject({
        code: 'INPUT_INVALID',
        message: 'INPUT_INVALID',
      })
    await expect(
      runInstructionTrial(deps, {
        ...trialInput,
        scope: { ...orgA, automationKey: 'unknown.key' },
      }),
    ).rejects.toMatchObject({ code: 'AUTOMATION_UNKNOWN' })
    await expect(
      runInstructionTrial(deps, { ...trialInput, definitions: { automations: [] } as never }),
    ).rejects.toMatchObject({ code: 'DEFINITION_INVALID' })
    expect(ai.calls).toHaveLength(0)
    const store = open()
    for (const op of [
      () => readInstructionTrial(store.d1, { scope: orgA, trialId: '' }),
      () => listInstructionTrials(store.d1, { scope: orgA, revisionId: 'bad\0id' }),
      () => listInstructionTrials(store.d1, { scope: orgA, page: { cursor: 'garbage' } }),
      () =>
        listInstructionTrials(store.d1, {
          scope: orgA,
          page: { cursor: Buffer.from('{"reservedAt":"x","id":"t"}').toString('base64url') },
        }),
    ])
      await expect(op()).rejects.toMatchObject({ code: 'INPUT_INVALID' })
  })

  it('refuses a prompt that is not a string, with no charge', async () => {
    const store = open()
    const revisionId = await edit(store, orgA, null, 'marker-r1')
    const ai = scriptedInference([valid()])
    const error = await tryRevision(store, {
      scope: orgA,
      revisionId,
      ai,
      buildPrompt: () => ({ text: 'marker-prompt' }) as never,
    }).catch((error: unknown) => error)
    expect(error).toMatchObject({ code: 'PROMPT_FAILED' })
    noMarker(error)
    expect(trialRows(store)).toEqual([])
  })

  it('lists trials newest first by page and by revision, without content', async () => {
    const store = open()
    const r1 = await edit(store, orgA, null, 'marker-r1')
    const r2 = await edit(store, orgA, r1, 'marker-r2')
    const ids: string[] = []
    for (const [offset, revisionId] of [
      [0, r1],
      [1, r2],
      [1, r1],
    ] as const) {
      vi.setSystemTime(day + offset)
      const result = await tryRevision(store, {
        scope: orgA,
        revisionId,
        ai: scriptedInference([valid()]),
      })
      if (!result.ok) throw new Error('expected trial')
      ids.push(result.trialId)
    }
    const expected = [...[ids[1], ids[2]].sort().reverse(), ids[0]]
    let cursor: string | null = null
    const seen: string[] = []
    do {
      const listed = await listInstructionTrials(store.d1, {
        scope: orgA,
        page: { limit: 1, cursor },
      })
      noMarker(listed)
      seen.push(...listed.page.items.map((trial) => trial.id))
      cursor = listed.page.nextCursor
    } while (cursor)
    expect(seen).toEqual(expected)
    const ofR1 = await listInstructionTrials(store.d1, { scope: orgA, revisionId: r1 })
    expect(ofR1.page.items.map((trial) => trial.id)).toEqual([ids[2], ids[0]])
  })

  it('backs the limit, the single finish and the kept charge with the database', async () => {
    const store = open()
    const revisionId = await edit(store, orgA, null, 'marker-r1')
    await spend(store, revisionId, 5)
    const [row] = trialRows(store)
    const insert = (id: string, outcome: string | null, org = 'org-a', dayText = '2026-03-10') =>
      store.sqlite
        .prepare(
          `INSERT INTO kit_instruction_trials (id, org_id, automation_key, revision_id, actor_id,
            day, reserved_at, profile, max_attempts, output_tokens, total_tokens, outcome,
            failure, attempts, tokens, finished_at)
          VALUES (?, ?, 'example.summary', ?, 'actor-1', ?, 0, 'trial', 2, 64, 256, ?, NULL, ?, ?, ?)`,
        )
        .run(id, org, revisionId, dayText, outcome, outcome && 1, outcome && 0, outcome && 0)
    expect(() => insert('sixth', null)).toThrow(/daily limit/)
    expect(() => insert('forged', 'succeeded', 'org-a', '2026-03-11')).toThrow(/unfinished/)
    expect(() => insert('other-scope', null, 'org-b', '2026-03-11')).toThrow(/FOREIGN KEY/)
    expect(() =>
      store.sqlite
        .prepare(
          "UPDATE kit_instruction_trials SET failure = 'output-invalid', outcome = 'failed' WHERE id = ?",
        )
        .run(row?.id),
    ).toThrow(/once/)
    expect(() => store.sqlite.prepare('DELETE FROM kit_instruction_trials').run()).toThrow(
      /never deleted/,
    )
    expect(trialRows(store)).toHaveLength(5)
    const columns = (
      store.sqlite.prepare('PRAGMA table_info(kit_instruction_trials)').all() as { name: string }[]
    )
      .map((column) => column.name)
      .sort()
    expect(
      getTableConfig(kitInstructionTrials)
        .columns.map((column) => column.name)
        .sort(),
    ).toEqual(columns)
    const rows = await createDb(store.d1, { kitInstructionTrials })
      .select()
      .from(kitInstructionTrials)
    expect(rows).toHaveLength(5)
    expect(rows[0]).toMatchObject({ orgId: 'org-a', outcome: 'succeeded', revisionId })
  })
})

it('throws without the trials module, and tries revisions kept from before it', async () => {
  const store = storeWithHistoryOnly()
  const revisionId = await edit(store, orgA, null, 'marker-r1')
  const ai = scriptedInference([valid()])
  await unconfirmed(tryRevision(store, { scope: orgA, revisionId, ai }))
  expect(ai.calls).toHaveLength(0)
  await expect(readInstructionTrial(store.d1, { scope: orgA, trialId: 't' })).rejects.toThrow()
  await expect(listInstructionTrials(store.d1, { scope: orgA })).rejects.toThrow()
  applyTrials(store)
  expect(await tryRevision(store, { scope: orgA, revisionId, ai })).toMatchObject({
    outcome: 'succeeded',
  })
  const without = storeWithoutInstructions()
  const error = await tryRevision(without, { scope: orgA, revisionId, ai }).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toMatchObject({ code: 'TRIAL_UNCONFIRMED' })
})
