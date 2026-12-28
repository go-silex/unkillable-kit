import { describe, expect, it } from 'vitest'
import { createMemoryDb } from '../run/test/memory-db'
import { kitDb, seedRunRow as seedRun } from '../run/test/seed-run'
import { cancelRun, getRun, persistRunBundle } from './index'

describe('cancelRun', () => {
  it('CAS queued or running → cancelled and returns 1', async () => {
    for (const status of ['queued', 'running'] as const) {
      const db = createMemoryDb()
      const runId = `run_${status}`
      await seedRun(db, runId, 'org_a', status)
      expect(await cancelRun(kitDb(db), { id: runId, orgId: 'org_a' })).toBe(1)
      expect((await getRun(kitDb(db), runId, 'org_a'))?.status).toBe('cancelled')
    }
  })

  it('returns 0 for foreign org and leaves status', async () => {
    const db = createMemoryDb()
    await seedRun(db, 'run_org', 'org_a', 'queued')
    expect(await cancelRun(kitDb(db), { id: 'run_org', orgId: 'org_b' })).toBe(0)
    expect((await getRun(kitDb(db), 'run_org', 'org_a'))?.status).toBe('queued')
  })

  it('returns 0 for terminal statuses', async () => {
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
      const db = createMemoryDb()
      const runId = `run_${status}`
      await seedRun(db, runId, 'org_a', status)
      expect(await cancelRun(kitDb(db), { id: runId, orgId: 'org_a' })).toBe(0)
      expect((await getRun(kitDb(db), runId, 'org_a'))?.status).toBe(status)
    }
  })
})

// Characterization/regression: persistRunBundle already refuses non-queued|running on main
// (status IN guard). Kept here as the single pin for that path; do not duplicate in drive-cancel.
describe('persistRunBundle after cancel', () => {
  it('does not write succeeded over cancelled (characterization)', async () => {
    const db = createMemoryDb()
    await seedRun(db, 'run_persist', 'org_a', 'running')
    expect(await cancelRun(kitDb(db), { id: 'run_persist', orgId: 'org_a' })).toBe(1)
    const changes = await persistRunBundle(kitDb(db), {
      runId: 'run_persist',
      orgId: 'org_a',
      status: 'succeeded',
      receiptJson: JSON.stringify({ receiptVersion: 1, tokensUsed: 0, tasks: {} }),
    })
    expect(changes).toBe(0)
    expect((await getRun(kitDb(db), 'run_persist', 'org_a'))?.status).toBe('cancelled')
  })
})
