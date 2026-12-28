import { baMember, baUser } from '@kit/auth/schema'
import { createDb, type KitD1Database } from '@kit/db'
import { kitNotifications } from '@kit/notifications/schema'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { schema } from '../../db/schema'
import { createAppNotificationPersistencePorts } from '../../services/notifications/app'
import { createNotificationFixture } from './fixture.test-support'

// Count standalone membership reads that retrieve roles, independently of SQL formatting,
// selected columns and predicate shape. Validation's user-ID-only read is separate.
function countMembershipRoleReads<T extends KitD1Database>(db: T) {
  let count = 0
  const statements = new WeakMap<object, object>()
  function wrapStatement(statement: object, roleRead: boolean): object {
    const wrapped = new Proxy(statement, {
      get(target, key) {
        const method = Reflect.get(target, key, target)
        if (typeof method !== 'function') return method
        if (key === 'bind') {
          return (...args: unknown[]) =>
            wrapStatement(Reflect.apply(method, target, args), roleRead)
        }
        return (...args: unknown[]) => {
          if (roleRead && (key === 'all' || key === 'first' || key === 'raw')) count++
          return Reflect.apply(method, target, args)
        }
      },
    })
    statements.set(wrapped, statement)
    return wrapped
  }
  const wrapped = new Proxy(db, {
    get(target, key) {
      const method = Reflect.get(target, key, target)
      if (typeof method !== 'function') return method
      if (key === 'prepare') {
        return (sql: string) => {
          const roleRead =
            /^\s*select\b/i.test(sql) &&
            /\bfrom\s+["`[]?member\b/i.test(sql) &&
            /\brole\b|\bselect\s+\*/i.test(sql)
          return wrapStatement(Reflect.apply(method, target, [sql]), roleRead)
        }
      }
      if (key === 'batch') {
        return (batch: object[]) =>
          Reflect.apply(method, target, [batch.map((s) => statements.get(s) ?? s)])
      }
      return method.bind(target)
    },
  })
  return {
    db: wrapped,
    get count() {
      return count
    },
  }
}

describe('task reassignment membership reads', () => {
  it.each([1, 50])('uses bounded fresh role reads for %i new recipients', async (size) => {
    const f = await createNotificationFixture()
    try {
      const orgId = 'org_acme'
      const ids = Array.from({ length: size }, (_, i) => `task_member_${i}`)
      for (const id of ids) {
        await f.db.insert(baUser).values({ id, name: id, email: `${id}@example.test` })
        await f.db
          .insert(baMember)
          .values({ id: `member_${id}`, organizationId: orgId, userId: id, role: 'member' })
      }
      const headers = await f.headersFor('user_staff', orgId)
      const created = await f.app.request(
        '/api/tasks',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            title: 'Reassignment',
            boardKey: 'main',
            visibility: 'shared',
            assigneeIds: [],
          }),
        },
        f.env,
      )
      expect(created.status).toBe(201)
      const { task } = (await created.json()) as { task: { id: string } }
      const measured = countMembershipRoleReads(f.env.DB)
      const response = await f.app.request(
        `/api/tasks/${task.id}`,
        {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ assigneeIds: ids }),
        },
        { ...f.env, DB: measured.db },
      )
      expect(response.status).toBe(200)
      expect(measured.count).toBe(2)
      const notices = await f.db
        .select()
        .from(kitNotifications)
        .where(eq(kitNotifications.sourceId, task.id))
      expect(new Set(notices.map(({ userId }) => userId))).toEqual(new Set(ids))
      expect(notices).toHaveLength(size)

      const accessReads = countMembershipRoleReads(f.env.DB)
      const access = await createAppNotificationPersistencePorts(
        createDb(accessReads.db, schema),
      ).recipientAccess({ orgId, userIds: ids, moduleId: 'tasks' })
      expect(accessReads.count).toBe(1)
      expect([...access.keys()]).toEqual(ids)
      for (const id of ids) {
        expect(access.get(id)).toEqual({
          organizationActive: true,
          member: true,
          moduleReadable: true,
        })
      }
    } finally {
      f.env.close()
    }
  })
})
