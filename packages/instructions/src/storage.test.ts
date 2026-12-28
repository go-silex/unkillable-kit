import { createDb } from '@kit/db'
import { getTableConfig } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import { kitInstructionRevisions } from './drizzle-schema'
import {
  appendInstructionRevision,
  listInstructionRevisions,
  readInstructionRevision,
} from './repos'
import { faultyD1 } from './test/inference'
import {
  fixtureDefinitions,
  orgA,
  revisionCount,
  stores,
  storeWithoutInstructions,
} from './test/stores'

const definitions = fixtureDefinitions()
const input = {
  scope: orgA,
  expectedHeadId: null,
  revision: { origin: 'edit' as const, content: 'marker-storage' },
  actorId: 'actor-1',
  definitions,
}

describe.each(stores)('validation and storage on %s store', (_, open) => {
  it('rejects malformed scope, ids and actor without disclosing input', async () => {
    const { d1 } = open()
    for (const scope of [
      undefined,
      { ...orgA, organizationId: '' },
      { ...orgA, organizationId: 'bad\0id' },
      { ...orgA, organizationId: 'a'.repeat(257) },
      { ...orgA, automationKey: 'Bad' },
    ]) {
      for (const op of [
        () => listInstructionRevisions(d1, { scope: scope as never }),
        () => readInstructionRevision(d1, { scope: scope as never, revisionId: 'r1' }),
        () => appendInstructionRevision(d1, { ...input, scope: scope as never }),
      ]) {
        await expect(op()).rejects.toMatchObject({
          code: 'INPUT_INVALID',
          message: 'INPUT_INVALID',
        })
      }
    }
    for (const id of ['', 'bad\0id', 'a'.repeat(257)]) {
      await expect(
        readInstructionRevision(d1, { scope: orgA, revisionId: id }),
      ).rejects.toMatchObject({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' })
      await expect(appendInstructionRevision(d1, { ...input, actorId: id })).rejects.toMatchObject({
        code: 'INPUT_INVALID',
        message: 'INPUT_INVALID',
      })
      await expect(
        appendInstructionRevision(d1, { ...input, expectedHeadId: id }),
      ).rejects.toMatchObject({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' })
    }
    await expect(
      appendInstructionRevision(d1, { ...input, definitions: { automations: [] } as never }),
    ).rejects.toMatchObject({
      code: 'DEFINITION_INVALID',
      message: 'DEFINITION_INVALID',
    })
  })

  it('propagates rejected, missing and lost batch acknowledgements', async () => {
    const store = open()
    const broken = faultyD1(store, () => 'rollback')
    await expect(appendInstructionRevision(broken, input)).rejects.toThrow(
      'marker-batch-rolled-back',
    )
    expect(revisionCount(store)).toBe(0)
    await expect(appendInstructionRevision({ prepare: store.d1.prepare }, input)).rejects.toThrow()
    expect(revisionCount(store)).toBe(0)
    const lost = faultyD1(store, () => 'lose-ack')
    await expect(appendInstructionRevision(lost, input)).rejects.toThrow('marker-ack-lost')
    expect(revisionCount(store)).toBe(1)
    const listed = await listInstructionRevisions(store.d1, { scope: orgA })
    expect(listed.page.items).toHaveLength(1)
    expect(JSON.stringify(listed)).not.toContain('marker-')
    expect(await appendInstructionRevision(store.d1, input)).toEqual({
      ok: false,
      reason: 'head-conflict',
    })
  })

  it('enforces immutable revisions and exposes matching Drizzle schema and rows', async () => {
    const store = open()
    const result = await appendInstructionRevision(store.d1, input)
    if (!result.ok) throw new Error('expected append')
    const before = store.sqlite.prepare('SELECT * FROM kit_instruction_revisions').all()
    expect(() =>
      store.sqlite
        .prepare('UPDATE kit_instruction_revisions SET content = ? WHERE id = ?')
        .run('marker-changed', result.revision.id),
    ).toThrow()
    expect(store.sqlite.prepare('SELECT * FROM kit_instruction_revisions').all()).toEqual(before)
    const columns = (
      store.sqlite.prepare('PRAGMA table_info(kit_instruction_revisions)').all() as {
        name: string
      }[]
    )
      .map((column) => column.name)
      .sort()
    expect(
      getTableConfig(kitInstructionRevisions)
        .columns.map((column) => column.name)
        .sort(),
    ).toEqual(columns)
    const db = createDb(store.d1, { kitInstructionRevisions })
    const rows = await db.select().from(kitInstructionRevisions)
    expect(rows).toMatchObject([
      {
        id: result.revision.id,
        orgId: 'org-a',
        automationKey: 'example.summary',
        content: 'marker-storage',
        sequence: 1,
      },
    ])
  })
})

it('throws on absent storage, while unknown definitions fail before database access', async () => {
  const { d1 } = storeWithoutInstructions()
  await expect(listInstructionRevisions(d1, { scope: orgA })).rejects.toThrow()
  await expect(
    readInstructionRevision(d1, { scope: orgA, revisionId: 'revision-1' }),
  ).rejects.toThrow()
  await expect(appendInstructionRevision(d1, input)).rejects.toThrow()
  await expect(
    appendInstructionRevision(d1, { ...input, scope: { ...orgA, automationKey: 'unknown.key' } }),
  ).rejects.toMatchObject({
    code: 'AUTOMATION_UNKNOWN',
    message: 'AUTOMATION_UNKNOWN',
  })
})
