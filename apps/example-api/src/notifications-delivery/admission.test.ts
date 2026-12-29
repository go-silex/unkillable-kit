import { createDb } from '@kit/db'
import { countD1RoundTrips } from '@kit/db/testing'
import type { DeliveryRef } from '@kit/notifications'
import { loadDelivery } from '@kit/notifications/repos'
import {
  kitNotificationDeliveries,
  kitNotificationOrganizationDeliveries,
  kitNotifications,
} from '@kit/notifications/schema'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { schema } from '../db/schema'
import { deliveryWorkflowId } from '../services/notifications/delivery-identity'
import { createMemoryEnv } from '../test/memory-env'
import { createNotificationDeliveryRuntime } from './admission'
import { deliveryOutcomeSchema } from './types'

const deadline = 86_400_000

describe('notification delivery admission', () => {
  function fixture() {
    const env = createMemoryEnv()
    const db = createDb(env.DB, schema)
    const measured = countD1RoundTrips(env.DB)
    let onRead: (values: unknown[]) => void = () => {}
    const statements = new WeakMap<object, object>()
    const bindingDb = new Proxy(measured.db, {
      get(target, key) {
        if (key === 'batch') {
          return (batch: object[]) =>
            target.batch(batch.map((stmt) => statements.get(stmt) ?? stmt) as D1PreparedStatement[])
        }
        if (key !== 'prepare') return Reflect.get(target, key, target)
        return (query: string) => {
          const statement = target.prepare(query)
          if (!(query.includes('admission_deadline_at') && query.startsWith('select'))) {
            return statement
          }
          return new Proxy(statement, {
            get(stmt, method) {
              if (method !== 'bind') return Reflect.get(stmt, method, stmt)
              return (...values: unknown[]) => {
                const bound = stmt.bind(...values)
                const wrapped = new Proxy(bound, {
                  get(boundStmt, operation) {
                    const value = Reflect.get(boundStmt, operation, boundStmt)
                    if (operation !== 'raw' && operation !== 'all') return value
                    return (...args: unknown[]) => {
                      onRead(values)
                      return Reflect.apply(value, boundStmt, args)
                    }
                  },
                })
                statements.set(wrapped, bound)
                return wrapped
              }
            },
          })
        }
      },
    })
    let time = 120_000
    const get = vi.fn(
      async (_id: string): Promise<{ status(): Promise<{ status: string; output?: unknown }> }> => {
        throw new Error('unavailable')
      },
    )
    const create = vi.fn(async (_input: { id: string; params: DeliveryRef }): Promise<void> => {})
    const binding = { get, create } as unknown as Workflow<DeliveryRef>
    const runtime = createNotificationDeliveryRuntime(
      createDb(bindingDb, schema),
      { NOTIFICATION_DELIVERY: binding },
      () => time,
    )
    async function seed(
      id: string,
      options: {
        orgId?: string
        kind?: DeliveryRef['kind']
        channel?: string
        createdAt?: number
      } = {},
    ) {
      const kind = options.kind ?? 'user'
      const ref: DeliveryRef = {
        orgId: options.orgId ?? 'org',
        kind,
        id: `${kind === 'user' ? 'u' : 'o'}_${id}`,
      }
      const createdAt = options.createdAt ?? 0
      const common = {
        id: ref.id,
        orgId: ref.orgId,
        channel: options.channel ?? 'email',
        status: 'pending',
        createdAt,
        workflowId: await deliveryWorkflowId(ref),
        admissionStatus: 'pending',
        admissionDeadlineAt: createdAt + deadline,
        attemptCount: 0,
      }
      if (ref.kind === 'user') {
        await db.insert(kitNotifications).values({
          id: `n_${id}`,
          orgId: ref.orgId,
          userId: 'user',
          typeKey: 'test',
          sourceKind: 'test',
          sourceId: id,
          paramsJson: '{}',
          createdAt,
        })
        await db.insert(kitNotificationDeliveries).values({ ...common, notificationId: `n_${id}` })
      } else {
        await db.insert(kitNotificationOrganizationDeliveries).values({
          ...common,
          destinationId: id,
          typeKey: 'test',
          sourceKind: 'test',
          sourceId: id,
          paramsJson: '{}',
        })
      }
      return ref
    }
    return {
      db,
      measured,
      runtime,
      async admit(ref: DeliveryRef) {
        expect(await runtime.admitDeliveries([ref])).toEqual([])
      },
      get,
      create,
      seed,
      onRead(callback: (values: unknown[]) => void) {
        onRead = callback
      },
      setTime(value: number) {
        time = value
      },
    }
  }

  it('recovers a lost create response by positive lookup without creating another owner', async () => {
    const f = fixture()
    const ref = await f.seed('lost')
    const id = await deliveryWorkflowId(ref)
    let present = false
    f.get.mockImplementation(async () => {
      if (!present) throw new Error('not visible')
      return { status: async () => ({ status: 'running' }) }
    })
    f.create.mockImplementation(async () => {
      present = true
      throw new Error('response lost')
    })
    await f.admit(ref)
    await f.admit(ref)
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.create).toHaveBeenCalledWith({ id, params: ref })
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'admitted',
      workflowId: id,
    })
  })

  it('does not treat an admitted owner with an unavailable lookup as absent', async () => {
    const f = fixture()
    const ref = await f.seed('admitted')
    await f.db
      .update(kitNotificationDeliveries)
      .set({ admissionStatus: 'admitted', admittedAt: 1 })
      .where(eq(kitNotificationDeliveries.id, ref.id))
    await f.admit(ref)
    expect(f.create).not.toHaveBeenCalled()
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'admitted',
      admittedAt: 1,
    })
  })
  it('keeps an ambiguous create unknown and retries with the same identity only inside the window', async () => {
    const f = fixture()
    const ref = await f.seed('ambiguous')
    const id = await deliveryWorkflowId(ref)
    f.create.mockRejectedValue(new Error('exists'))
    await f.admit(ref)
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'unknown',
    })
    await f.admit(ref)
    expect(f.create).toHaveBeenCalledTimes(2)
    expect(f.create).toHaveBeenNthCalledWith(1, { id, params: ref })
    expect(f.create).toHaveBeenNthCalledWith(2, { id, params: ref })
    f.setTime(deadline)
    await f.admit(ref)
    expect(f.create).toHaveBeenCalledTimes(2)
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'expired',
    })
  })

  it('never contacts the binding for terminal or mismatched identity rows', async () => {
    const f = fixture()
    const terminal = await f.seed('terminal')
    const mismatch = await f.seed('mismatch')
    await f.db
      .update(kitNotificationDeliveries)
      .set({ status: 'sent', finishedAt: 1 })
      .where(eq(kitNotificationDeliveries.id, terminal.id))
    await f.db
      .update(kitNotificationDeliveries)
      .set({ workflowId: `nd-v1-${'a'.repeat(64)}` })
      .where(eq(kitNotificationDeliveries.id, mismatch.id))
    expect(await f.runtime.admitDeliveries([terminal, mismatch])).toEqual([])
    expect(f.get).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    expect(await loadDelivery(f.db, terminal)).toMatchObject({ status: 'sent', finishedAt: 1 })
    expect(await loadDelivery(f.db, mismatch)).toMatchObject({
      status: 'pending',
      admissionStatus: 'pending',
    })
  })

  it('rechecks server time after an unsuccessful slow lookup and expires without creating', async () => {
    const f = fixture()
    const ref = await f.seed('slow')
    f.setTime(deadline - 1)
    f.get.mockImplementation(async () => {
      f.setTime(deadline)
      throw new Error('timeout')
    })
    await f.admit(ref)
    expect(f.create).not.toHaveBeenCalled()
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'expired',
    })
  })

  it('accepts late positive proof when a concurrent observer expires the row during lookup', async () => {
    const f = fixture()
    const ref = await f.seed('late')
    f.setTime(deadline - 1)
    f.get.mockImplementation(async () => ({
      status: async () => {
        f.setTime(deadline)
        await f.db
          .update(kitNotificationDeliveries)
          .set({ admissionStatus: 'expired' })
          .where(eq(kitNotificationDeliveries.id, ref.id))
        return { status: 'rollingBack' }
      },
    }))
    await f.admit(ref)
    expect(f.create).not.toHaveBeenCalled()
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'admitted',
      admittedAt: deadline,
    })
  })

  it.each([
    ['complete', { status: 'sent', code: null }, 'sent', null],
    ['errored', undefined, 'failed', 'delivery_workflow_errored'],
    ['terminated', undefined, 'failed', 'delivery_workflow_terminated'],
  ])('projects observed %s to the pending receipt', async (status, output, result, code) => {
    const f = fixture()
    const ref = await f.seed('projection')
    f.get.mockResolvedValue({ status: async () => ({ status, output }) })
    await f.admit(ref)
    expect(f.create).not.toHaveBeenCalled()
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      admissionStatus: 'admitted',
      status: result,
      errorCode: code,
    })
  })

  it('refuses pending as a Workflow outcome', () => {
    expect(deliveryOutcomeSchema.safeParse({ status: 'pending', code: null }).success).toBe(false)
  })

  it('does not project invalid completion output or overwrite a concurrent terminal receipt', async () => {
    const f = fixture()
    const invalid = await f.seed('invalid')
    f.get.mockResolvedValue({
      status: async () => ({
        status: 'complete',
        output: { status: 'sent', code: null, secret: 'private' },
      }),
    })
    await f.admit(invalid)
    expect(await loadDelivery(f.db, invalid)).toMatchObject({
      status: 'pending',
      admissionStatus: 'admitted',
    })
    const raced = await f.seed('raced')
    f.get.mockResolvedValue({
      status: async () => {
        await f.db
          .update(kitNotificationDeliveries)
          .set({ status: 'skipped', errorCode: 'resolved', finishedAt: 5 })
          .where(eq(kitNotificationDeliveries.id, raced.id))
        return { status: 'complete', output: { status: 'sent', code: null } }
      },
    })
    await f.admit(raced)
    expect(await loadDelivery(f.db, raced)).toMatchObject({
      status: 'skipped',
      errorCode: 'resolved',
      finishedAt: 5,
    })
    expect(f.create).not.toHaveBeenCalled()
  })

  it('keeps unsupported organization/email pending until admission expires', async () => {
    const f = fixture()
    const ref = await f.seed('unsupported', { kind: 'organization' })
    await f.admit(ref)
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'unknown',
    })
    f.setTime(deadline)
    await f.admit(ref)
    expect(await loadDelivery(f.db, ref)).toMatchObject({
      status: 'pending',
      admissionStatus: 'expired',
    })
    expect(f.get).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
  })

  it.each([['user'], ['organization']] as const)(
    'admits a pending %s Slack delivery',
    async (kind) => {
      const f = fixture()
      const ref = await f.seed('slack', { kind, channel: 'slack' })
      await f.admit(ref)
      expect(f.create).toHaveBeenCalledWith({ id: await deliveryWorkflowId(ref), params: ref })
      expect(await loadDelivery(f.db, ref)).toMatchObject({
        status: 'pending',
        admissionStatus: 'admitted',
        channel: 'slack',
      })
    },
  )

  it('bounds round trips while admitting every new owner in a group', async () => {
    const f = fixture()
    const refs = []
    for (let i = 0; i < 20; i++) refs.push(await f.seed(`user${i}`))
    expect(await f.runtime.admitDeliveries(refs)).toEqual([])
    f.measured.assertAtMost('20 new Deliveries', 6)
    expect(f.create).toHaveBeenCalledTimes(refs.length)
    for (const ref of refs) {
      expect(await loadDelivery(f.db, ref)).toMatchObject({
        admissionStatus: 'admitted',
        workflowId: await deliveryWorkflowId(ref),
        admittedAt: 120_000,
      })
    }
  })

  it('rechecks the whole group after lookups, including a sibling resolved in flight', async () => {
    const f = fixture()
    const resolved = await f.seed('resolved')
    const live = await f.seed('live')
    const foreign = await f.seed('foreign', { orgId: 'other' })
    const organization = await f.seed('org', { kind: 'organization', channel: 'slack' })
    f.get.mockRejectedValueOnce(new Error('missing')).mockImplementationOnce(async () => {
      await f.db
        .update(kitNotificationDeliveries)
        .set({ status: 'skipped', errorCode: 'resolved', finishedAt: 5 })
        .where(eq(kitNotificationDeliveries.id, resolved.id))
      throw new Error('missing')
    })
    expect(
      await f.runtime.admitDeliveries([resolved, live, { ...foreign, orgId: 'org' }, organization]),
    ).toEqual([])
    expect(f.create).toHaveBeenCalledTimes(2)
    for (const ref of [live, organization]) {
      expect(f.create).toHaveBeenCalledWith({ id: await deliveryWorkflowId(ref), params: ref })
      expect(await loadDelivery(f.db, ref)).toMatchObject({ admissionStatus: 'admitted' })
    }
    expect(await loadDelivery(f.db, resolved)).toMatchObject({ status: 'skipped' })
    expect(await loadDelivery(f.db, foreign)).toMatchObject({ admissionStatus: 'pending' })
  })

  it.each(['first', 'pre-create'] as const)(
    'isolates a failed %s pending read and continues healthy siblings',
    async (phase) => {
      const f = fixture()
      const rejected = await f.seed(`read-${phase}-rejected`)
      const sibling = await f.seed(`read-${phase}-sibling`)
      let groupedReads = 0
      const failingRead = phase === 'first' ? 1 : 2
      let failedGroup = false
      let failedSingleton = false
      f.onRead((values) => {
        const hasRejected = values.includes(rejected.id)
        const hasSibling = values.includes(sibling.id)
        if (hasRejected && hasSibling) groupedReads++
        if (hasRejected && hasSibling && groupedReads === failingRead) {
          failedGroup = true
          throw new Error('group read failed')
        }
        if (failedGroup && hasRejected && !hasSibling) {
          failedSingleton = true
          throw new Error('singleton read failed')
        }
      })
      expect(await f.runtime.admitDeliveries([rejected, sibling])).toEqual([rejected])
      expect(failedGroup).toBe(true)
      expect(failedSingleton).toBe(true)
      expect(f.get).toHaveBeenCalledTimes(phase === 'first' ? 1 : 2)
      expect(f.create).toHaveBeenCalledTimes(1)
      expect(f.create).toHaveBeenCalledWith({
        id: await deliveryWorkflowId(sibling),
        params: sibling,
      })
      expect(await loadDelivery(f.db, sibling)).toMatchObject({ admissionStatus: 'admitted' })
      expect(await loadDelivery(f.db, rejected)).toMatchObject({ admissionStatus: 'pending' })
    },
  )

  it('starts sibling lookups before one lookup resolves a sibling', async () => {
    const f = fixture()
    const first = await f.seed('overlap-first')
    const resolved = await f.seed('overlap-resolved')
    const firstId = await deliveryWorkflowId(first)
    const resolvedId = await deliveryWorkflowId(resolved)
    let resolutionCompleted = false
    let staleLookup = false
    f.get.mockImplementation(async (id) => {
      if (id === firstId) {
        await f.db
          .update(kitNotificationDeliveries)
          .set({ status: 'skipped', errorCode: 'resolved', finishedAt: 5 })
          .where(eq(kitNotificationDeliveries.id, resolved.id))
        resolutionCompleted = true
      } else if (id === resolvedId && resolutionCompleted) {
        staleLookup = true
      }
      throw new Error('missing')
    })
    expect(await f.runtime.admitDeliveries([first, resolved])).toEqual([])
    expect(f.get).toHaveBeenCalledTimes(2)
    expect(staleLookup).toBe(false)
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.create).toHaveBeenCalledWith({ id: firstId, params: first })
    expect(await loadDelivery(f.db, resolved)).toMatchObject({ status: 'skipped' })
  })

  it('isolates a rejected receipt without repeating a native create or dropping siblings', async () => {
    const f = fixture()
    const rejected = await f.seed('rejected')
    const sibling = await f.seed('sibling')
    await f.db.run(
      sql.raw(`CREATE TRIGGER reject_one BEFORE UPDATE ON kit_notification_deliveries
      WHEN OLD.id = 'u_rejected' BEGIN SELECT RAISE(ABORT, 'rejected'); END`),
    )
    expect(await f.runtime.admitDeliveries([sibling, rejected])).toEqual([rejected])
    expect(f.create).toHaveBeenCalledTimes(2)
    expect(await loadDelivery(f.db, rejected)).toMatchObject({ admissionStatus: 'pending' })
    expect(await loadDelivery(f.db, sibling)).toMatchObject({ admissionStatus: 'admitted' })
  })

  it('does not turn a single ambiguous native create into proof for the whole batch', async () => {
    const f = fixture()
    const uncertain = await f.seed('uncertain')
    const siblings = []
    for (let i = 0; i < 12; i++) siblings.push(await f.seed(`sibling${i}`))
    f.create.mockRejectedValueOnce(new Error('response lost'))
    expect(await f.runtime.admitDeliveries([uncertain, ...siblings])).toEqual([])
    expect(f.create).toHaveBeenCalledTimes(13)
    expect(await loadDelivery(f.db, uncertain)).toMatchObject({ admissionStatus: 'unknown' })
    for (const ref of siblings) {
      expect(await loadDelivery(f.db, ref)).toMatchObject({ admissionStatus: 'admitted' })
    }
  })

  it('reconciles only the requested organization and one bounded page of old intentions', async () => {
    const f = fixture()
    const first = await f.seed('first')
    const second = await f.seed('second')
    const foreign = await f.seed('foreign', { orgId: 'foreign' })
    const recent = await f.seed('recent', { createdAt: 119_999 })
    await f.runtime.reconcileDeliveryAdmissions({ orgId: 'org', now: 120_000, limit: 1 })
    const rows = await Promise.all(
      [first, second, foreign, recent].map((ref) => loadDelivery(f.db, ref)),
    )
    expect(rows.slice(0, 2).filter((row) => row?.admissionStatus === 'admitted')).toHaveLength(1)
    expect(rows.slice(0, 2).filter((row) => row?.admissionStatus === 'pending')).toHaveLength(1)
    expect(rows[2]).toMatchObject({ admissionStatus: 'pending' })
    expect(rows[3]).toMatchObject({ admissionStatus: 'pending' })
    expect(f.create).toHaveBeenCalledTimes(1)
  })
})
