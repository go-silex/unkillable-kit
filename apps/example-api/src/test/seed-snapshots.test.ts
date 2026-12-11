import { afterEach, describe, expect, it, vi } from 'vitest'
import { demoNotes, demoUsers } from '../db/schema'
import { createSeededDemoApi, createSeededTenancyApi } from './api-fixture'
import { createMemoryEnv } from './memory-env'

afterEach(() => vi.useRealTimers())

describe('seeded SQLite snapshots', () => {
  it('keeps clones isolated, foreign keys enabled, and sessions absent', async () => {
    const first = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const second = await createSeededDemoApi({ seed: { notes: true, environment: 'test' } })
    const notes = await second.db.select().from(demoNotes).all()
    expect(notes.length).toBeGreaterThan(0)
    await first.db.delete(demoNotes).run()
    expect(await second.db.select().from(demoNotes).all()).toEqual(notes)
    await expect(second.env.DB.prepare('PRAGMA foreign_keys').first()).resolves.toEqual({
      foreign_keys: 1,
    })
    await expect(
      second.env.DB.prepare('SELECT count(*) AS n FROM session').first(),
    ).resolves.toEqual({ n: 0 })
  })

  it('keeps the no-notes and tenancy snapshots distinct', async () => {
    const demo = await createSeededDemoApi({ seed: { notes: false, environment: 'test' } })
    const tenancy = await createSeededTenancyApi()
    expect(await demo.db.select().from(demoNotes).all()).toEqual([])
    expect((await demo.db.select().from(demoUsers).all()).length).toBeGreaterThan(0)
    expect(await tenancy.db.select().from(demoUsers).all()).toEqual([])
  })

  it('uses the real seeder for a custom or mocked clock', async () => {
    const custom = await createSeededDemoApi({
      seed: { notes: false, now: 123456789, environment: 'test' },
    })
    expect((await custom.db.select().from(demoUsers).all())[0]?.createdAt).toBe(123456789)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(234567890)
    const mocked = await createSeededDemoApi({ seed: { notes: false, environment: 'test' } })
    expect((await mocked.db.select().from(demoUsers).all())[0]?.createdAt).toBe(234567890)
  })

  it('does not allocate or own a database when DB is overridden', async () => {
    const owner = createMemoryEnv()
    const env = createMemoryEnv({ DB: owner.DB, through: 'not-a-migration.sql' })
    env.close()
    expect(env.DB).toBe(owner.DB)
    await expect(owner.DB.prepare('SELECT 1 AS n').first()).resolves.toEqual({ n: 1 })
  })
})
