/** ADR-0032 D10, the admission steps of go-silex/unkillable-kit#753, on fresh and upgraded stores. */
import { executeD1Batch, type KitD1Statement, prepareD1BatchAssertion } from '@kit/db'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { interpretAdmitInstructionPinResults } from './repos'
import { step9Day, throughStep9 } from './test/scenario'
import { activate, admit, planned, resolve, rows, tested } from './test/selection'
import { orgA, type Store, stores } from './test/stores'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(step9Day)
})
afterEach(() => {
  vi.useRealTimers()
})

/** The App's admission write for one job; an idempotent retry writes nothing for an existing job. */
type AppWrite = (id: string, idempotent?: boolean) => KitD1Statement

/** The App's admission table and its write: one row per job, inserted once. */
function appJobs(store: Store): { write: AppWrite; rows: () => unknown[] } {
  store.sqlite.exec('CREATE TABLE app_jobs (id TEXT PRIMARY KEY, label TEXT NOT NULL)')
  const insert = store.d1.prepare('INSERT INTO app_jobs (id, label) VALUES (?, ?)')
  const retry = store.d1.prepare('INSERT OR IGNORE INTO app_jobs (id, label) VALUES (?, ?)')
  return {
    write: (id: string, idempotent = false) => (idempotent ? retry : insert).bind(id, 'job'),
    rows: () => store.sqlite.prepare('SELECT id FROM app_jobs ORDER BY id').all(),
  }
}

/** The App's admission, its guard, then the plan (ADR-0032 D7 step 4). */
async function admitWithApp(
  store: Store,
  write: AppWrite,
  admissionKey: string,
  idempotent = false,
) {
  const plan = await planned(store, admissionKey)
  const guard = prepareD1BatchAssertion(store.d1, sql`changes() <> 1`)
  const results = await executeD1Batch(store.d1, [
    write(admissionKey, idempotent),
    guard,
    ...plan.statements,
  ])
  return interpretAdmitInstructionPinResults(plan, results.slice(2, 2 + plan.statements.length))
}

describe.each(stores)('D10 admission steps on a %s store', (_, open) => {
  it('step 14: a failing App statement in a planned admission leaves neither pin nor App row', async () => {
    const { store, r3 } = (await throughStep9(open))()
    const jobs = appJobs(store)
    expect(await admitWithApp(store, jobs.write, 'job-14')).toEqual({
      ok: true,
      pin: { source: 'revision', revisionId: r3 },
      created: true,
    })
    const pins = rows(store, 'pins')
    store.sqlite.exec(
      "CREATE TRIGGER app_jobs_refuse BEFORE INSERT ON app_jobs WHEN NEW.id = 'job-14b' BEGIN SELECT RAISE(ABORT, 'refused'); END",
    )
    await expect(admitWithApp(store, jobs.write, 'job-14b')).rejects.toThrow()
    expect(jobs.rows()).toEqual([{ id: 'job-14' }])
    expect(rows(store, 'pins')).toEqual(pins)
    expect(await resolve(store, orgA, 'job-14b')).toEqual({ ok: false, reason: 'pin-not-found' })
  })

  it('step 16: an App write that admits nothing aborts; a later admission pins the then-current selection', async () => {
    const { store, r1 } = (await throughStep9(open))()
    const jobs = appJobs(store)
    // The App row exists from an earlier attempt that never pinned (outside the Kit).
    store.sqlite.prepare("INSERT INTO app_jobs (id, label) VALUES ('job-16', 'job')").run()
    const pins = rows(store, 'pins')
    await expect(admitWithApp(store, jobs.write, 'job-16', true)).rejects.toThrow()
    expect(jobs.rows()).toEqual([{ id: 'job-16' }])
    expect(rows(store, 'pins')).toEqual(pins)
    // The selection moves before the App's next, admitting, write.
    expect(await activate(store, orgA, r1, 4)).toMatchObject({ ok: true, version: 5 })
    expect(await admitWithApp(store, jobs.write, 'job-16b')).toEqual({
      ok: true,
      pin: { source: 'revision', revisionId: r1 },
      created: true,
    })
    expect(await resolve(store, orgA, 'job-2')).toMatchObject({ content: 'marker-r1' })
  })

  it('step 17: an admission racing an activation pins the selection that committed first', async () => {
    const { store, r3 } = (await throughStep9(open))()
    const r4 = await tested(store, orgA, r3, 'marker-r4')
    // Admission commits first: the old revision.
    const first = await planned(store, 'job-17a')
    const before = interpretAdmitInstructionPinResults(
      first,
      await executeD1Batch(store.d1, [...first.statements]),
    )
    expect(await activate(store, orgA, r4, 4)).toMatchObject({ ok: true, version: 5 })
    // Planned before the activation, committed after it: the new revision.
    const second = await planned(store, 'job-17b')
    const switched = await activate(store, orgA, r3, 5)
    const after = interpretAdmitInstructionPinResults(
      second,
      await executeD1Batch(store.d1, [...second.statements]),
    )
    expect([before.pin, switched, after.pin]).toEqual([
      { source: 'revision', revisionId: r3 },
      { ok: true, revisionId: r3, version: 6 },
      { source: 'revision', revisionId: r3 },
    ])
    // Concurrent in the same tick: whichever batch commits first decides, never a mix.
    const third = await planned(store, 'job-17c')
    const [, raced] = await Promise.all([
      activate(store, orgA, r4, 6),
      executeD1Batch(store.d1, [...third.statements]).then((results) =>
        interpretAdmitInstructionPinResults(third, results),
      ),
    ])
    expect(await admit(store, orgA, 'job-17c')).toEqual({ ...raced, created: false })
    expect([r3, r4]).toContain(raced.pin.source === 'revision' ? raced.pin.revisionId : null)
  })
})
