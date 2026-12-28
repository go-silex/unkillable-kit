/** Storage of the `instruction_selection` module: backstops, Drizzle shape, upgrade and absence. */
import { createDb } from '@kit/db'
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import {
  kitInstructionDefaults,
  kitInstructionPins,
  kitInstructionSelections,
} from './drizzle-schema'
import { activateInstructionRevision, readInstructionSelection } from './repos'
import { day, freezeDay } from './test/frozen-day'
import { edit } from './test/inference'
import { activate, admit, resolve, rows, selectionOf, tested } from './test/selection'
import { applySelection, orgA, orgB, type Store, stores, storeWithTrialsOnly } from './test/stores'

freezeDay()

function run(store: Store, statement: string, ...values: unknown[]) {
  return () => store.sqlite.prepare(statement).run(...values)
}

describe.each(stores)('selection storage on a %s store', (_, open) => {
  it('refuses any write the Kit operations never make', async () => {
    const store = open()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const untested = await edit(store, orgA, r1, 'marker-untested')
    const other = await tested(store, orgB, null, 'marker-org-b')
    const insert =
      'INSERT INTO kit_instruction_selections (org_id, automation_key, revision_id, version, actor_id, activated_at) VALUES (?, ?, ?, ?, ?, ?)'
    // No first selection above version 1, for an untested revision, or across scopes.
    expect(run(store, insert, 'org-a', 'example.summary', r1, 2, 'actor-1', day)).toThrow()
    expect(run(store, insert, 'org-a', 'example.summary', untested, 1, 'actor-1', day)).toThrow()
    expect(run(store, insert, 'org-a', 'example.summary', other, 1, 'actor-1', day)).toThrow()
    expect(rows(store, 'selections')).toEqual([])
    // A default pin before any activation, then no default pin once one is active.
    expect(await admit(store, orgA, 'job-1')).toMatchObject({ created: true })
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ version: 1 })
    const r2 = await tested(store, orgA, untested, 'marker-r2')
    const selected = rows(store, 'selections')
    const update = 'UPDATE kit_instruction_selections SET revision_id = ?, version = ?'
    for (const [revisionId, version] of [
      [r2, 3],
      [r2, 1],
      [r1, 2],
      [untested, 2],
    ] as const)
      expect(run(store, update, revisionId, version)).toThrow()
    expect(run(store, 'UPDATE kit_instruction_selections SET org_id = ?', 'org-b')).toThrow()
    expect(run(store, 'DELETE FROM kit_instruction_selections')).toThrow()
    expect(rows(store, 'selections')).toEqual(selected)

    const pin =
      'INSERT INTO kit_instruction_pins (org_id, automation_key, admission_key, source, revision_id, default_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    expect(
      run(store, pin, 'org-a', 'example.summary', 'job-2', 'default', null, 'v1', day),
    ).toThrow()
    expect(
      run(store, pin, 'org-a', 'example.summary', 'job-2', 'revision', r2, null, day),
    ).toThrow()
    expect(
      run(store, pin, 'org-a', 'example.summary', 'job\n2', 'revision', r1, null, day),
    ).toThrow()
    expect(
      run(store, pin, 'org-a', 'example.summary', 'job-2', 'revision', r1, 'v1', day),
    ).toThrow()
    const pins = rows(store, 'pins')
    expect(run(store, 'UPDATE kit_instruction_pins SET default_version = ?', 'v2')).toThrow()
    expect(run(store, 'DELETE FROM kit_instruction_pins')).toThrow()
    expect(rows(store, 'pins')).toEqual(pins)
    const defaults = rows(store, 'defaults')
    expect(
      run(store, 'UPDATE kit_instruction_defaults SET content = ?', 'marker-changed'),
    ).toThrow()
    expect(run(store, 'DELETE FROM kit_instruction_defaults')).toThrow()
    expect(rows(store, 'defaults')).toEqual(defaults)
    // Rows referenced by a trial, the selection or a pin cannot be removed.
    expect(run(store, 'DELETE FROM kit_instruction_revisions WHERE id = ?', r1)).toThrow()
  })

  it('exposes Drizzle declarations matching the stored tables', async () => {
    const store = open()
    const tables: [string, SQLiteTable][] = [
      ['kit_instruction_selections', kitInstructionSelections],
      ['kit_instruction_defaults', kitInstructionDefaults],
      ['kit_instruction_pins', kitInstructionPins],
    ]
    for (const [name, table] of tables) {
      const columns = (
        store.sqlite.prepare('SELECT name FROM pragma_table_info(?)').all(name) as {
          name: string
        }[]
      )
        .map((column) => column.name)
        .sort()
      expect(
        getTableConfig(table)
          .columns.map((column) => column.name)
          .sort(),
      ).toEqual(columns)
    }
    const r1 = await tested(store, orgA, null, 'marker-r1')
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ version: 1 })
    expect(await admit(store, orgA, 'job-1')).toMatchObject({ created: true })
    const db = createDb(store.d1, { kitInstructionSelections, kitInstructionPins })
    expect(await db.select().from(kitInstructionSelections)).toEqual([
      {
        orgId: 'org-a',
        automationKey: 'example.summary',
        revisionId: r1,
        version: 1,
        actorId: 'actor-1',
        activatedAt: day,
      },
    ])
    expect(await db.select().from(kitInstructionPins)).toEqual([
      {
        orgId: 'org-a',
        automationKey: 'example.summary',
        admissionKey: 'job-1',
        source: 'revision',
        revisionId: r1,
        defaultVersion: null,
        createdAt: day,
      },
    ])
  })
})

it('activates evidence recorded before the upgrade; history and trials keep working', async () => {
  const store = storeWithTrialsOnly()
  const r1 = await tested(store, orgA, null, 'marker-r1')
  const untested = await edit(store, orgA, r1, 'marker-untested')
  // Without the module, every selection operation throws its storage error.
  await expect(readInstructionSelection(store.d1, { scope: orgA })).rejects.toThrow()
  await expect(
    activateInstructionRevision(store.d1, {
      scope: orgA,
      revisionId: r1,
      expectedVersion: 0,
      actorId: 'actor-1',
    }),
  ).rejects.toThrow()
  await expect(admit(store, orgA, 'job-1')).rejects.toThrow()
  await expect(resolve(store, orgA, 'job-1')).rejects.toThrow()
  const before = store.sqlite.prepare('SELECT * FROM kit_instruction_trials').all()

  applySelection(store)
  expect(store.sqlite.prepare('SELECT * FROM kit_instruction_trials').all()).toEqual(before)
  expect(await admit(store, orgA, 'job-1')).toMatchObject({ pin: { source: 'default' } })
  expect(await activate(store, orgA, untested, 0)).toEqual({
    ok: false,
    reason: 'revision-not-tested',
  })
  expect(await activate(store, orgA, r1, 0)).toEqual({ ok: true, revisionId: r1, version: 1 })
  expect(await admit(store, orgA, 'job-2')).toMatchObject({
    pin: { source: 'revision', revisionId: r1 },
  })
  const r2 = await tested(store, orgA, untested, 'marker-r2')
  expect(await activate(store, orgA, r2, 1)).toMatchObject({ version: 2 })
  expect(await selectionOf(store, orgA)).toEqual({ version: 2, active: r2 })
})
