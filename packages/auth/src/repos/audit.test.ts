import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { auditEvents } from '../tenancy-schema'
import { insertFirstLoginIfAbsent } from './audit'
import { createMemoryD1 } from './memory-d1'

describe('insertFirstLoginIfAbsent', () => {
  it('returns true only when the insert writes the row', async () => {
    const db = createMemoryD1()
    const first = { id: 'login-a', createdAt: 10, targetId: 'user-a' }
    expect(await insertFirstLoginIfAbsent(db, first)).toBe(true)
    expect(await insertFirstLoginIfAbsent(db, { ...first, id: 'again', createdAt: 20 })).toBe(false)
    expect(await insertFirstLoginIfAbsent(db, { ...first, targetId: 'user-b' })).toBe(false)
    expect(
      await insertFirstLoginIfAbsent(db, { ...first, id: 'login-b', targetId: 'user-b' }),
    ).toBe(true)
    const ids = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(eq(auditEvents.action, 'first_login'))
    expect(ids.map((row) => row.id).sort()).toEqual(['login-a', 'login-b'])
  })
})
