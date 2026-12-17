import { describe, expect, it, vi } from 'vitest'
import {
  ForgeConflictError,
  type ForgeGroupChange,
  ForgeTransportError,
  runForgeSyncBestEffort,
  syncGroupChange,
  syncGroupMembers,
  syncMemberChange,
} from './index'
import { createFakeForge } from './test/fake-forge'

// Synthetic directory only: no real people, groups or network.
const ada = { subject: 'subject-ada', name: 'Ada', affiliation: 'internal' } as const
const core: ForgeGroupChange = {
  externalType: 'unit',
  externalId: 'core',
  name: 'Core',
  kind: 'unit',
  affiliation: 'internal',
  slugHint: 'core-team',
  members: ['subject-ada', 'subject-ada'],
  status: 'active',
}
const outage = new ForgeTransportError('PUT /members/:subject', 503, 'x', null)

describe('syncMemberChange', () => {
  it('upserts an active member, then removes it', async () => {
    const forge = createFakeForge()
    expect(await syncMemberChange(forge.client, { ...ada, status: 'active' })).toBe(true)
    expect(forge.members.get('subject-ada')?.status).toBe('active')
    expect(await syncMemberChange(forge.client, { ...ada, status: 'removed' })).toBe(true)
    expect(forge.writes).toEqual([
      {
        kind: 'upsertMember',
        subject: 'subject-ada',
        input: { name: 'Ada', email: null, affiliation: 'internal', status: 'active' },
      },
      {
        kind: 'upsertMember',
        subject: 'subject-ada',
        input: { name: 'Ada', email: null, affiliation: 'internal', status: 'removed' },
      },
    ])
    expect(forge.members.get('subject-ada')?.status).toBe('removed')
  })

  it('reports a Forge failure to onError and resolves false', async () => {
    const forge = createFakeForge()
    forge.fault(() => outage)
    const onError = vi.fn()
    const result = syncMemberChange(forge.client, { ...ada, status: 'active' }, { onError })
    await expect(result).resolves.toBe(false)
    expect(onError).toHaveBeenCalledWith(outage, forge.writes[0])
  })

  it('reports invalid input as a TypeError without a request', async () => {
    const forge = createFakeForge()
    const onError = vi.fn()
    const change = { ...ada, affiliation: 'partner', status: 'active' } as never
    expect(await syncMemberChange(forge.client, change, { onError })).toBe(false)
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError)
    expect(onError.mock.calls[0]?.[1]).toBeUndefined()
    expect(forge.writes).toEqual([])
    // Without a handler the failure is only the `false` result.
    expect(await syncMemberChange(forge.client, change)).toBe(false)
  })

  it('survives a handler that throws or rejects', async () => {
    const forge = createFakeForge()
    forge.fault(() => outage)
    const change = { ...ada, status: 'active' } as const
    const throwing = () => {
      throw new Error('handler')
    }
    const rejecting = () => Promise.reject(new Error('handler'))
    await expect(syncMemberChange(forge.client, change, { onError: throwing })).resolves.toBe(false)
    await expect(syncMemberChange(forge.client, change, { onError: rejecting })).resolves.toBe(
      false,
    )
  })
})

describe('syncGroupChange', () => {
  it('upserts an active group, then replaces its deduplicated member set', async () => {
    const forge = createFakeForge()
    await syncMemberChange(forge.client, { ...ada, status: 'active' })
    expect(await syncGroupChange(forge.client, core)).toBe(true)
    expect(forge.writes.slice(1)).toEqual([
      {
        kind: 'upsertGroup',
        externalType: 'unit',
        externalId: 'core',
        input: {
          name: 'Core',
          kind: 'unit',
          affiliation: 'internal',
          status: 'active',
          slugHint: 'core-team',
        },
      },
      {
        kind: 'replaceGroupMembers',
        externalType: 'unit',
        externalId: 'core',
        subjects: ['subject-ada'],
      },
    ])
    const { slugHint: _, ...withoutHint } = core
    expect(await syncGroupChange(forge.client, { ...withoutHint, kind: undefined })).toBe(true)
    expect(forge.writes[3]).toMatchObject({ input: { kind: null } })
    expect(forge.writes[3]).not.toHaveProperty('input.slugHint')
  })

  it('archives without a member set or slug hint, whatever members it carries', async () => {
    const forge = createFakeForge()
    const members = Array.from({ length: 1100 }, (_, i) => `${i}`.padStart(255, 's'))
    expect(await syncGroupChange(forge.client, { ...core, members, status: 'archived' })).toBe(true)
    expect(forge.writes).toEqual([
      {
        kind: 'upsertGroup',
        externalType: 'unit',
        externalId: 'core',
        input: { name: 'Core', kind: 'unit', affiliation: 'internal', status: 'archived' },
      },
    ])
  })

  it('skips the member set when the upsert fails, and reports a failed set', async () => {
    const forge = createFakeForge()
    const onError = vi.fn()
    const conflict = new ForgeConflictError('PUT', 409, 'affiliation_immutable', null)
    const clear = forge.fault((write) => (write.kind === 'upsertGroup' ? conflict : undefined))
    expect(await syncGroupChange(forge.client, core, { onError })).toBe(false)
    expect(forge.writes).toHaveLength(1)
    expect(onError).toHaveBeenCalledWith(conflict, forge.writes[0])

    clear()
    // `subject-ada` is not an active member: Forge refuses the set, the helper still resolves.
    expect(await syncGroupChange(forge.client, core, { onError })).toBe(false)
    expect(onError.mock.calls[1]?.[0]).toMatchObject({ code: 'unprocessable' })
  })

  it('reports invalid input without a request', async () => {
    const forge = createFakeForge()
    const onError = vi.fn()
    const change = { ...core, status: 'deleted' } as never
    expect(await syncGroupChange(forge.client, change, { onError })).toBe(false)
    expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError)
    expect(forge.writes).toEqual([])
  })
})

describe('syncGroupMembers', () => {
  it('replaces a deduplicated set and reports refusals', async () => {
    const forge = createFakeForge()
    forge.seedMember({ subject: 'subject-ada' })
    forge.seedGroup({ externalType: 'unit', externalId: 'core' })
    const key = { externalType: 'unit', externalId: 'core' }
    expect(await syncGroupMembers(forge.client, key, ['subject-ada', 'subject-ada'])).toBe(true)
    expect(forge.groups.get('unit/core')?.members).toEqual(new Set(['subject-ada']))

    const onError = vi.fn()
    const missing = { externalType: 'unit', externalId: 'missing' }
    expect(await syncGroupMembers(forge.client, missing, [], { onError })).toBe(false)
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ code: 'not_found' })
  })

  it('reports an invalid key or subject without a request', async () => {
    const forge = createFakeForge()
    const onError = vi.fn()
    const key = { externalType: 'Unit', externalId: 'core' }
    expect(await syncGroupMembers(forge.client, key, [], { onError })).toBe(false)
    const valid = { externalType: 'unit', externalId: 'core' }
    expect(await syncGroupMembers(forge.client, valid, [''], { onError })).toBe(false)
    expect(onError.mock.calls.map(([error]) => String(error))).toEqual([
      expect.stringMatching(/externalType: Invalid external type/),
      expect.stringMatching(/at 0: Invalid subject/),
    ])
    expect(forge.writes).toEqual([])
  })
})

describe('runForgeSyncBestEffort', () => {
  function setup(waitUntilError?: Error) {
    const tasks: Promise<void>[] = []
    const waitUntil = (promise: Promise<void>) => {
      tasks.push(promise)
      if (waitUntilError) throw waitUntilError
    }
    return { tasks, waitUntil }
  }

  it('hands the task to waitUntil and returns before it runs', async () => {
    const { tasks, waitUntil } = setup()
    const task = vi.fn(async () => {})
    const onError = vi.fn()
    expect(runForgeSyncBestEffort(waitUntil, task, onError)).toBeUndefined()
    expect(task).not.toHaveBeenCalled()
    await Promise.all(tasks)
    expect(task).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('reports a rejection or a synchronous throw instead of propagating it', async () => {
    const { tasks, waitUntil } = setup()
    const onError = vi.fn()
    runForgeSyncBestEffort(waitUntil, () => Promise.reject(outage), onError)
    runForgeSyncBestEffort(
      waitUntil,
      () => {
        throw outage
      },
      onError,
    )
    await expect(Promise.all(tasks)).resolves.toEqual([undefined, undefined])
    expect(onError.mock.calls).toEqual([
      [outage, undefined],
      [outage, undefined],
    ])
  })

  it('reports a failing waitUntil and ignores a failing handler', async () => {
    const failure = new Error('waitUntil')
    const { tasks, waitUntil } = setup(failure)
    const onError = vi.fn()
    expect(() => runForgeSyncBestEffort(waitUntil, async () => {}, onError)).not.toThrow()
    expect(onError).toHaveBeenCalledWith(failure, undefined)

    // An async scheduler that rejects is reported too, never left unhandled.
    const rejected = new Error('async waitUntil')
    const asyncOnError = vi.fn()
    runForgeSyncBestEffort(
      async () => Promise.reject(rejected),
      async () => {},
      asyncOnError,
    )
    await vi.waitFor(() => expect(asyncOnError).toHaveBeenCalledWith(rejected, undefined))

    const throwing = () => {
      throw new Error('handler')
    }
    const plain = setup()
    runForgeSyncBestEffort(plain.waitUntil, () => Promise.reject(outage), throwing)
    await expect(Promise.all([...tasks, ...plain.tasks])).resolves.toBeDefined()
  })
})
