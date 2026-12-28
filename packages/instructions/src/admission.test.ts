/** ADR-0032 D7: admission pins, default rows and resolution, on fresh and upgraded stores. */
import { executeD1Batch, prepareD1BatchAssertion } from '@kit/db'
import { sql } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import {
  admitInstructionPin,
  interpretAdmitInstructionPinResults,
  planAdmitInstructionPin,
  resolveInstructionPin,
} from './repos'
import { day, freezeDay } from './test/frozen-day'
import { captureLogs, faultyD1, noMarker } from './test/inference'
import { activate, admit, planned, resolve, rows, tested } from './test/selection'
import {
  fixtureDefinitions,
  orgA,
  orgATitle,
  orgB,
  stores,
  storeWithoutInstructions,
} from './test/stores'

freezeDay()

const definitions = fixtureDefinitions()
const defaultPin = (defaultVersion = 'v1') => ({ source: 'default' as const, defaultVersion })

describe.each(stores)('admission pins on a %s store', (_, open) => {
  it('pins the default while none is active, then the Active revision at commit', async () => {
    const store = open()
    const logs = captureLogs()
    expect(await admit(store, orgA, 'job-1')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: true,
    })
    expect(await admit(store, orgA, 'job-1')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: false,
    })
    expect(rows(store, 'defaults')).toEqual([
      {
        org_id: 'org-a',
        automation_key: 'example.summary',
        version: 'v1',
        content: 'marker-default-summary-v1',
        recorded_at: day,
      },
    ])
    // Tested revisions are not used until one is activated.
    const r1 = await tested(store, orgA, null, 'marker-r1')
    expect(await admit(store, orgA, 'job-2')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: true,
    })
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ ok: true, version: 1 })
    const revisionPin = { source: 'revision', revisionId: r1 }
    expect(await admit(store, orgA, 'job-3')).toEqual({ ok: true, pin: revisionPin, created: true })
    expect(await admit(store, orgA, 'job-1')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: false,
    })
    // Other scopes pin their own default.
    expect(await admit(store, orgB, 'job-1')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: true,
    })
    expect(await admit(store, orgATitle, 'job-1')).toEqual({
      ok: true,
      pin: defaultPin(),
      created: true,
    })
    expect(await resolve(store, orgATitle, 'job-1')).toMatchObject({
      content: 'marker-default-title-v1',
    })
    expect(await resolve(store, orgA, 'job-3')).toEqual({
      ok: true,
      pin: revisionPin,
      content: 'marker-r1',
    })
    noMarker(rows(store, 'pins'))
    expect(logs.join('\n')).not.toContain('marker-')
  })

  it('resolves the frozen content after an edit, a switch, a rollback and a default change', async () => {
    const store = open()
    expect(await admit(store, orgA, 'job-default')).toMatchObject({ created: true })
    const r1 = await tested(store, orgA, null, 'marker-r1')
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ version: 1 })
    expect(await admit(store, orgA, 'job-r1')).toMatchObject({ created: true })
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    await tested(store, orgA, r2, 'marker-r3-edit')
    expect(await activate(store, orgA, r2, 1)).toMatchObject({ version: 2 })
    expect(await admit(store, orgA, 'job-r2')).toMatchObject({ created: true })
    expect(await activate(store, orgA, r1, 2)).toMatchObject({ version: 3 })
    const v2 = fixtureDefinitions({ version: 'v2', summary: 'marker-default-v2' })
    expect(await admit(store, orgA, 'job-v2', v2)).toEqual({
      ok: true,
      pin: { source: 'revision', revisionId: r1 },
      created: true,
    })
    expect(
      await Promise.all(
        ['job-default', 'job-r1', 'job-r2', 'job-v2'].map((key) => resolve(store, orgA, key)),
      ),
    ).toEqual([
      { ok: true, pin: defaultPin(), content: 'marker-default-summary-v1' },
      { ok: true, pin: { source: 'revision', revisionId: r1 }, content: 'marker-r1' },
      { ok: true, pin: { source: 'revision', revisionId: r2 }, content: 'marker-r2' },
      { ok: true, pin: { source: 'revision', revisionId: r1 }, content: 'marker-r1' },
    ])
    // Resolution reads no selection, head, definition or current default: missing keys never fall back.
    for (const [scope, key] of [
      [orgA, 'job-absent'],
      [orgB, 'job-r1'],
      [orgATitle, 'job-r1'],
    ] as const)
      expect(await resolve(store, scope, key)).toEqual({ ok: false, reason: 'pin-not-found' })
  })

  it('refuses a reused default version at planning, and aborts on one recorded before commit', async () => {
    const store = open()
    const reused = fixtureDefinitions({ summary: 'marker-default-reused' })
    expect(await admit(store, orgA, 'job-1')).toMatchObject({ created: true })
    const before = { pins: rows(store, 'pins'), defaults: rows(store, 'defaults') }
    const refused = await planAdmitInstructionPin(store.d1, {
      scope: orgA,
      admissionKey: 'job-2',
      definitions: reused,
    })
    expect(refused).toEqual({ ok: false, reason: 'default-version-conflict' })
    noMarker(refused)
    // An already pinned key is refused too while the definitions reuse the version.
    expect(await admit(store, orgA, 'job-1', reused)).toEqual({
      ok: false,
      reason: 'default-version-conflict',
    })
    expect({ pins: rows(store, 'pins'), defaults: rows(store, 'defaults') }).toEqual(before)

    // Planned with v2 absent; another admission records v2 with other content before commit.
    const v2 = fixtureDefinitions({ version: 'v2', summary: 'marker-default-v2' })
    const v2Other = fixtureDefinitions({ version: 'v2', summary: 'marker-default-v2-other' })
    const plan = await planned(store, 'job-3', v2)
    expect(await admit(store, orgA, 'job-4', v2Other)).toMatchObject({ created: true })
    const committed = { pins: rows(store, 'pins'), defaults: rows(store, 'defaults') }
    await expect(executeD1Batch(store.d1, [...plan.statements])).rejects.toThrow()
    expect({ pins: rows(store, 'pins'), defaults: rows(store, 'defaults') }).toEqual(committed)
    expect(await resolve(store, orgA, 'job-3')).toEqual({ ok: false, reason: 'pin-not-found' })
    // The same version and content recorded concurrently is not a conflict.
    const same = await planned(store, 'job-5', v2Other)
    expect(await admit(store, orgA, 'job-6', v2Other)).toMatchObject({ created: true })
    expect(
      interpretAdmitInstructionPinResults(
        same,
        await executeD1Batch(store.d1, [...same.statements]),
      ),
    ).toEqual({ ok: true, pin: defaultPin('v2'), created: true })
  })

  it('pins the selection that committed first when admission races activation', async () => {
    const store = open()
    const r1 = await tested(store, orgA, null, 'marker-r1')
    const r2 = await tested(store, orgA, r1, 'marker-r2')
    // Admission planned before the first activation commits after it: the pin names r1.
    const early = await planned(store, 'job-1')
    expect(await activate(store, orgA, r1, 0)).toMatchObject({ version: 1 })
    expect(
      interpretAdmitInstructionPinResults(
        early,
        await executeD1Batch(store.d1, [...early.statements]),
      ),
    ).toEqual({ ok: true, pin: { source: 'revision', revisionId: r1 }, created: true })
    // Admission committed before a switch keeps r1; the next one pins r2.
    expect(await admit(store, orgA, 'job-2')).toMatchObject({ pin: { revisionId: r1 } })
    const late = await planned(store, 'job-3')
    expect(await activate(store, orgA, r2, 1)).toMatchObject({ version: 2 })
    expect(
      interpretAdmitInstructionPinResults(
        late,
        await executeD1Batch(store.d1, [...late.statements]),
      ),
    ).toMatchObject({ pin: { source: 'revision', revisionId: r2 } })
    // Two admissions of one key: one creates the pin, both return it.
    const raced = await Promise.all([admit(store, orgA, 'job-4'), admit(store, orgA, 'job-4')])
    expect(raced.map((result) => (result.ok ? result.created : null)).sort()).toEqual([false, true])
    for (const result of raced)
      expect(result).toMatchObject({ pin: { source: 'revision', revisionId: r2 } })
  })

  it('commits the pin only with an App admission that commits', async () => {
    const store = open()
    store.sqlite.exec('CREATE TABLE app_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL)')
    const job = (id: string, verb = 'INSERT') =>
      store.d1.prepare(`${verb} INTO app_jobs (id, org_id) VALUES (?, ?)`).bind(id, 'org-a')
    const admitted = prepareD1BatchAssertion(store.d1, sql`changes() <> 1`)
    const jobs = () => store.sqlite.prepare('SELECT id FROM app_jobs ORDER BY id').all()

    const plan = await planned(store, 'job-1')
    expect(plan.statements).toHaveLength(3)
    const results = await executeD1Batch(store.d1, [job('job-1'), admitted, ...plan.statements])
    expect(
      interpretAdmitInstructionPinResults(plan, results.slice(2, 2 + plan.statements.length)),
    ).toEqual({ ok: true, pin: defaultPin(), created: true })
    expect(jobs()).toEqual([{ id: 'job-1' }])
    // A failing App write rolls the pin and the default row back.
    const failing = await planned(store, 'job-2')
    await expect(
      executeD1Batch(store.d1, [job('job-1'), admitted, ...failing.statements]),
    ).rejects.toThrow()
    expect(await resolve(store, orgA, 'job-2')).toEqual({ ok: false, reason: 'pin-not-found' })
    // An idempotent App write that admits nothing aborts at the guard: no pin is created.
    const noop = await planned(store, 'job-3')
    await expect(
      executeD1Batch(store.d1, [job('job-1', 'INSERT OR IGNORE'), admitted, ...noop.statements]),
    ).rejects.toThrow()
    expect(await resolve(store, orgA, 'job-3')).toEqual({ ok: false, reason: 'pin-not-found' })
    expect(jobs()).toEqual([{ id: 'job-1' }])
    expect(rows(store, 'pins')).toHaveLength(1)
  })

  it('throws on malformed input, misfit results, unknown Automations and storage failures', async () => {
    const store = open()
    for (const admissionKey of ['', 'k'.repeat(129), 'job\u00e9', 'job\n1', 'job\0'])
      await expect(admit(store, orgA, admissionKey)).rejects.toMatchObject({
        code: 'INPUT_INVALID',
        message: 'INPUT_INVALID',
      })
    for (const admissionKey of [' ', '~'.repeat(128), 'run: 2026/03/10 ~1'])
      expect(await admit(store, orgA, admissionKey)).toMatchObject({ ok: true, created: true })
    await expect(
      resolveInstructionPin(store.d1, { scope: orgA, admissionKey: '' }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' })
    await expect(
      resolveInstructionPin(store.d1, {
        scope: { ...orgA, automationKey: 'Bad' },
        admissionKey: 'k',
      }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' })
    await expect(
      admit(store, { ...orgA, automationKey: 'unknown.key' }, 'job-1'),
    ).rejects.toMatchObject({ code: 'AUTOMATION_UNKNOWN', message: 'AUTOMATION_UNKNOWN' })
    await expect(
      admitInstructionPin(store.d1, {
        scope: orgA,
        admissionKey: 'job-1',
        definitions: { automations: [] } as never,
      }),
    ).rejects.toMatchObject({ code: 'DEFINITION_INVALID' })

    const plan = await planned(store, 'job-1')
    const results = await executeD1Batch(store.d1, [...plan.statements])
    const pin = { source: 'default', revision_id: null, default_version: 'v1' }
    for (const slice of [
      [],
      results.slice(1),
      [{ results: [pin] }, results[1], results[2]],
      [results[0], { results: [pin, pin] }, results[2]],
      [results[0], results[1], { results: [] }],
      [results[0], { results: [{ ...pin, default_version: 'v9' }] }, results[2]],
      [results[0], results[1], { results: [{ ...pin, source: 'revision' }] }],
    ])
      expect(() => interpretAdmitInstructionPinResults(plan, slice)).toThrowError(
        expect.objectContaining({ code: 'INPUT_INVALID', message: 'INPUT_INVALID' }),
      )

    const rejected = faultyD1(store, () => 'rollback')
    await expect(
      admitInstructionPin(rejected, { scope: orgA, admissionKey: 'job-2', definitions }),
    ).rejects.toThrow('marker-batch-rolled-back')
    expect(await resolve(store, orgA, 'job-2')).toEqual({ ok: false, reason: 'pin-not-found' })
  })
})

it('throws without the module, while unknown Automations fail before database access', async () => {
  const { d1 } = storeWithoutInstructions()
  await expect(
    admitInstructionPin(d1, { scope: orgA, admissionKey: 'job-1', definitions }),
  ).rejects.toThrow()
  await expect(resolveInstructionPin(d1, { scope: orgA, admissionKey: 'job-1' })).rejects.toThrow()
  await expect(
    admitInstructionPin(d1, {
      scope: { ...orgA, automationKey: 'unknown.key' },
      admissionKey: 'job-1',
      definitions,
    }),
  ).rejects.toMatchObject({ code: 'AUTOMATION_UNKNOWN' })
})
