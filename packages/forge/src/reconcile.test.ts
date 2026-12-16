import { describe, expect, it, vi } from 'vitest'
import {
  ForgeConflictError,
  type ForgeDirectorySnapshot,
  type ForgeProjectedGroup,
  type ForgeProjectedMember,
  ForgeTransportError,
  reconcileForgeDirectory,
} from './index'
import { createFakeForge } from './test/fake-forge'

// Synthetic directory only: no real people, groups or network.
const ada: ForgeProjectedMember = {
  subject: 'subject-ada',
  name: 'Ada',
  email: 'ada@example.test',
  affiliation: 'internal',
}
const bob: ForgeProjectedMember = { subject: 'subject-bob', name: 'Bob', affiliation: 'internal' }
const eve: ForgeProjectedMember = {
  subject: 'subject-eve',
  name: 'Eve',
  email: null,
  affiliation: 'external',
}
const core: ForgeProjectedGroup = {
  externalType: 'unit',
  externalId: 'core',
  name: 'Core',
  kind: 'unit',
  affiliation: 'internal',
  slugHint: 'core-team',
  members: ['subject-ada', 'subject-bob'],
}
const client1: ForgeProjectedGroup = {
  externalType: 'client_org',
  externalId: 'client-1',
  name: 'Client One',
  affiliation: 'external',
  members: ['subject-eve'],
}
const full: ForgeDirectorySnapshot = { members: [ada, bob, eve], groups: [core, client1] }

const changes = (report: { planned: readonly { change: string }[] }) =>
  report.planned.map((step) => step.change)

describe('reconcileForgeDirectory', () => {
  it('provisions an empty source in dependency order, then converges to no write', async () => {
    const forge = createFakeForge()
    const report = await reconcileForgeDirectory(forge.client, full)

    expect(changes(report)).toEqual([
      'createMember',
      'createMember',
      'createMember',
      'createGroup',
      'createGroup',
      'replaceGroupMembers',
      'replaceGroupMembers',
    ])
    expect(report.applied).toEqual(report.planned)
    expect(report.dryRun).toBe(false)
    expect(report.members.created).toEqual(['subject-ada', 'subject-bob', 'subject-eve'])
    expect(report.groups.created).toEqual([
      { externalType: 'unit', externalId: 'core' },
      { externalType: 'client_org', externalId: 'client-1' },
    ])
    expect(report.groups.membershipsReplaced).toHaveLength(2)
    expect(report.counts).toEqual({ planned: 7, applied: 7, warnings: 0, errors: 0 })
    expect(forge.writes[0]).toEqual({
      kind: 'upsertMember',
      subject: 'subject-ada',
      input: { name: 'Ada', email: 'ada@example.test', affiliation: 'internal', status: 'active' },
    })
    expect(forge.writes[3]).toEqual({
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
    })
    expect(forge.groups.get('unit/core')?.record.slug).toBe('core-team')

    const writes = forge.writes.length
    const again = await reconcileForgeDirectory(forge.client, full)
    expect(again.planned).toEqual([])
    expect(forge.writes).toHaveLength(writes)
  })

  it('dry run sends no write and plans exactly the writes a real run sends', async () => {
    const forge = createFakeForge()
    forge.seedMember({ subject: 'subject-ada', name: 'Old Ada', email: 'ada@example.test' })
    forge.seedMember({ subject: 'subject-gone' })
    forge.seedGroup({ externalType: 'unit', externalId: 'core', name: 'Core', kind: 'unit' }, [
      'subject-ada',
    ])
    forge.seedGroup({ externalType: 'unit', externalId: 'old' })

    const dry = await reconcileForgeDirectory(forge.client, full, { dryRun: true })
    expect(forge.writes).toEqual([])
    expect(dry.dryRun).toBe(true)
    expect(dry.applied).toEqual([])
    expect(dry.members).toEqual({
      created: ['subject-bob', 'subject-eve'],
      updated: ['subject-ada'],
      reactivated: [],
      removed: ['subject-gone'],
    })
    expect(dry.groups.archived).toEqual([{ externalType: 'unit', externalId: 'old' }])

    const real = await reconcileForgeDirectory(forge.client, full)
    expect(forge.writes).toEqual(dry.planned.map((step) => step.operation))
    expect(real.planned).toEqual(dry.planned)
    expect(real.members).toEqual(dry.members)
    expect(real.groups).toEqual(dry.groups)
  })

  it('updates renamed members and groups, kinds and emails without touching unchanged sets', async () => {
    const forge = createFakeForge()
    await reconcileForgeDirectory(forge.client, full)
    const before = forge.writes.length

    const report = await reconcileForgeDirectory(forge.client, {
      members: [{ ...ada, name: '  Ada L.  ', email: undefined }, bob, eve],
      groups: [{ ...core, name: 'Core Team', kind: null }, client1],
    })

    expect(changes(report)).toEqual(['updateMember', 'updateGroup'])
    expect(forge.writes.slice(before)).toEqual([
      {
        kind: 'upsertMember',
        subject: 'subject-ada',
        input: { name: 'Ada L.', email: null, affiliation: 'internal', status: 'active' },
      },
      {
        kind: 'upsertGroup',
        externalType: 'unit',
        externalId: 'core',
        input: { name: 'Core Team', kind: null, affiliation: 'internal', status: 'active' },
      },
    ])
    expect(forge.groups.get('unit/core')?.record.slug).toBe('core-team')
    expect(report.members.updated).toEqual(['subject-ada'])
    expect(report.groups.updated).toEqual([{ externalType: 'unit', externalId: 'core' }])
    // Trimmed names compare equal to what Forge stores: still idempotent.
    const again = await reconcileForgeDirectory(forge.client, {
      members: [{ ...ada, name: '  Ada L.  ', email: null }, bob, eve],
      groups: [{ ...core, name: 'Core Team', kind: null }, client1],
    })
    expect(again.planned).toEqual([])
  })

  it('replaces only the member sets that changed, collapsing duplicates', async () => {
    const forge = createFakeForge()
    await reconcileForgeDirectory(forge.client, full)
    const before = forge.writes.length

    const report = await reconcileForgeDirectory(forge.client, {
      members: full.members,
      groups: [{ ...core, members: ['subject-bob', 'subject-bob'] }, client1],
    })

    expect(forge.writes.slice(before)).toEqual([
      {
        kind: 'replaceGroupMembers',
        externalType: 'unit',
        externalId: 'core',
        subjects: ['subject-bob'],
      },
    ])
    expect(report.groups.membershipsReplaced).toEqual([
      { externalType: 'unit', externalId: 'core' },
    ])

    // Same size, different subjects is still a change; an emptied set clears the group.
    const swapped = await reconcileForgeDirectory(forge.client, {
      members: full.members,
      groups: [
        { ...core, members: ['subject-ada'] },
        { ...client1, members: [] },
      ],
    })
    expect(changes(swapped)).toEqual(['replaceGroupMembers', 'replaceGroupMembers'])
    expect(forge.groups.get('client_org/client-1')?.members.size).toBe(0)
    // An empty remote set skips the read and matches an empty desired set.
    const listAllGroupMembers = vi.spyOn(forge.client, 'listAllGroupMembers')
    expect(
      (
        await reconcileForgeDirectory(forge.client, {
          members: full.members,
          groups: [
            { ...core, members: ['subject-ada'] },
            { ...client1, members: [] },
          ],
        })
      ).planned,
    ).toEqual([])
    expect(listAllGroupMembers).toHaveBeenCalledTimes(1)
  })

  it('archives dropped groups only inside externalTypes', async () => {
    const forge = createFakeForge()
    forge.seedGroup({ externalType: 'unit', externalId: 'old' })
    forge.seedGroup({ externalType: 'pole', externalId: 'kept' })
    forge.seedGroup({ externalType: 'unit', externalId: 'archived', status: 'archived' })

    const scoped = await reconcileForgeDirectory(
      forge.client,
      { members: [], groups: [] },
      { externalTypes: ['unit'], dryRun: true },
    )
    expect(scoped.planned).toEqual([
      {
        change: 'archiveGroup',
        operation: {
          kind: 'upsertGroup',
          externalType: 'unit',
          externalId: 'old',
          input: { name: 'old', kind: null, affiliation: 'internal', status: 'archived' },
        },
      },
    ])

    const none = await reconcileForgeDirectory(
      forge.client,
      { members: [], groups: [] },
      { externalTypes: [], dryRun: true },
    )
    expect(none.planned).toEqual([])

    const unscoped = await reconcileForgeDirectory(forge.client, { members: [], groups: [] })
    expect(unscoped.groups.archived).toEqual([
      { externalType: 'unit', externalId: 'old' },
      { externalType: 'pole', externalId: 'kept' },
    ])
    expect(forge.groups.get('pole/kept')?.record.status).toBe('archived')
  })

  it('reactivates removed or pending members and archived groups, restoring their sets', async () => {
    const forge = createFakeForge()
    forge.seedMember({ subject: 'subject-ada', name: 'Ada', status: 'removed' })
    forge.seedMember({ subject: 'subject-bob', name: 'Bob', status: 'pending' })
    forge.seedGroup({
      externalType: 'unit',
      externalId: 'core',
      name: 'Core',
      kind: 'unit',
      status: 'archived',
    })

    const report = await reconcileForgeDirectory(forge.client, {
      members: [ada, bob],
      groups: [core],
    })

    expect(changes(report)).toEqual([
      'reactivateMember',
      'reactivateMember',
      'reactivateGroup',
      'replaceGroupMembers',
    ])
    expect(report.members.reactivated).toEqual(['subject-ada', 'subject-bob'])
    expect(report.groups.reactivated).toEqual([{ externalType: 'unit', externalId: 'core' }])
    // slugHint only applies at creation.
    expect(report.planned[2]?.operation).not.toHaveProperty('input.slugHint')
    expect(forge.groups.get('unit/core')?.members).toEqual(new Set(['subject-ada', 'subject-bob']))
    expect(
      (await reconcileForgeDirectory(forge.client, { members: [ada, bob], groups: [core] }))
        .planned,
    ).toEqual([])
  })

  it('removes only active members the snapshot dropped, keeping their metadata', async () => {
    const forge = createFakeForge()
    forge.seedMember({ subject: 'subject-gone', name: 'Gone', email: 'gone@example.test' })
    forge.seedMember({ subject: 'subject-old', status: 'removed' })
    forge.seedMember({ subject: 'subject-wait', status: 'pending' })
    forge.seedGroup({ externalType: 'unit', externalId: 'core', name: 'Core', kind: 'unit' }, [
      'subject-gone',
    ])

    const snapshot = { members: [ada], groups: [{ ...core, members: ['subject-ada'] }] }
    const report = await reconcileForgeDirectory(forge.client, snapshot)

    expect(report.planned.at(-1)).toEqual({
      change: 'removeMember',
      operation: {
        kind: 'upsertMember',
        subject: 'subject-gone',
        input: {
          name: 'Gone',
          email: 'gone@example.test',
          affiliation: 'internal',
          status: 'removed',
        },
      },
    })
    expect(report.members.removed).toEqual(['subject-gone'])
    expect(forge.members.get('subject-old')?.status).toBe('removed')
    expect(forge.members.get('subject-wait')?.status).toBe('pending')
  })

  it('isolates a protected admin and a transient failure, then converges', async () => {
    const forge = createFakeForge()
    forge.seedMember({ subject: 'subject-admin', role: 'admin' })
    const onError = vi.fn()
    const lastAdmin = new ForgeConflictError(
      'PUT /members/:subject',
      409,
      'last_admin_protected',
      null,
    )
    const outage = new ForgeTransportError('PUT /groups/:externalType/:externalId', 503, 'x', null)
    const clearAdmin = forge.fault((write) =>
      write.kind === 'upsertMember' && write.subject === 'subject-admin' ? lastAdmin : undefined,
    )
    const clearOutage = forge.fault((write) =>
      write.kind === 'upsertGroup' && write.externalId === 'client-1' ? outage : undefined,
    )

    const report = await reconcileForgeDirectory(forge.client, full, { onError })

    expect(report.warnings).toEqual([
      { step: report.planned.at(-1), code: 'last_admin_protected', error: lastAdmin },
    ])
    expect(report.errors.map(({ code, step }) => [code, step.change])).toEqual([
      ['x', 'createGroup'],
      // Forge refuses the set of the group that was not created; the run carries on.
      ['not_found', 'replaceGroupMembers'],
    ])
    expect(report.counts).toEqual({ planned: 8, applied: 5, warnings: 1, errors: 2 })
    expect(report.members.created).toHaveLength(3)
    expect(report.groups.created).toEqual([{ externalType: 'unit', externalId: 'core' }])
    expect(report.members.removed).toEqual([])
    expect(onError).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenCalledWith(outage, report.errors[0]?.step.operation)

    clearAdmin()
    clearOutage()
    const retry = await reconcileForgeDirectory(forge.client, full)
    expect(changes(retry)).toEqual(['createGroup', 'replaceGroupMembers', 'removeMember'])
    expect(retry.errors).toEqual([])
    expect((await reconcileForgeDirectory(forge.client, full)).planned).toEqual([])
  })

  it('reports non-Forge failures and an affiliation change Forge refuses as errors', async () => {
    const forge = createFakeForge()
    forge.seedGroup({ externalType: 'unit', externalId: 'core', name: 'Core', kind: 'unit' })
    forge.fault((write) => (write.kind === 'upsertMember' ? new Error('boom') : undefined))
    const throwing = vi.fn(() => {
      throw new Error('handler')
    })

    const report = await reconcileForgeDirectory(
      forge.client,
      { members: [eve], groups: [{ ...core, affiliation: 'external', members: [] }] },
      { onError: throwing },
    )

    expect(report.errors.map(({ code }) => code)).toEqual([
      'unexpected_error',
      'affiliation_immutable',
    ])
    expect(throwing).toHaveBeenCalledTimes(2)
  })

  it('throws a failed read before any write', async () => {
    const forge = createFakeForge()
    const failure = new ForgeTransportError('GET /members', 503, 'x', null)
    forge.failReads(failure)
    await expect(reconcileForgeDirectory(forge.client, full)).rejects.toBe(failure)
    expect(forge.writes).toEqual([])
  })

  describe('snapshot validation', () => {
    const cases: [string, unknown, Record<string, unknown>, RegExp][] = [
      ['not an object', null, {}, /at \(root\)/],
      ['an unknown field', { ...full, extra: 1 }, {}, /Unrecognized key/],
      [
        'an invalid affiliation',
        { members: [{ ...ada, affiliation: 'partner' }], groups: [] },
        {},
        /members\.0\.affiliation/,
      ],
      [
        'a blank name',
        { members: [{ ...ada, name: '   ' }], groups: [] },
        {},
        /members\.0\.name: Invalid name/,
      ],
      [
        'an invalid email',
        { members: [{ ...ada, email: 'nope' }], groups: [] },
        {},
        /members\.0\.email/,
      ],
      [
        'a dot subject',
        { members: [{ ...ada, subject: '..' }], groups: [] },
        {},
        /Invalid subject/,
      ],
      ['a duplicate subject', { members: [ada, ada], groups: [] }, {}, /members\.1\.subject/],
      [
        'a duplicate group',
        { members: full.members, groups: [core, core] },
        {},
        /groups\.1: Duplicate/,
      ],
      [
        'an invalid external type',
        { members: [], groups: [{ ...core, externalType: 'Unit', members: [] }] },
        {},
        /Invalid external type/,
      ],
      [
        'an invalid external ID',
        { members: [], groups: [{ ...core, externalId: '.', members: [] }] },
        {},
        /Invalid external ID/,
      ],
      [
        'an invalid kind',
        { members: [], groups: [{ ...core, kind: 'Unit-', members: [] }] },
        {},
        /Invalid kind/,
      ],
      [
        'an unknown group member',
        { members: [ada], groups: [core] },
        {},
        /groups\.0\.members: Subject not in members/,
      ],
      [
        'a member of the other affiliation',
        { members: [ada, eve], groups: [{ ...core, members: ['subject-eve'] }] },
        {},
        /Member affiliation differs/,
      ],
      [
        'more than 5000 members',
        {
          members: [],
          groups: [{ ...core, members: Array.from({ length: 5001 }, (_, i) => `s-${i}`) }],
        },
        {},
        /More than 5000 subjects/,
      ],
      [
        'a group outside externalTypes',
        full,
        { externalTypes: ['unit'] },
        /groups\.1\.externalType: Outside externalTypes/,
      ],
      ['an invalid external type scope', full, { externalTypes: ['Unit'] }, /externalTypes at 0/],
    ]

    it.each(cases)('rejects %s before any request', async (_, snapshot, options, message) => {
      const forge = createFakeForge()
      const listAllMembers = vi.spyOn(forge.client, 'listAllMembers')
      await expect(
        reconcileForgeDirectory(forge.client, snapshot as ForgeDirectorySnapshot, options),
      ).rejects.toThrow(message)
      expect(listAllMembers).not.toHaveBeenCalled()
    })

    it('never echoes projected values in the error', async () => {
      const forge = createFakeForge()
      const error = await reconcileForgeDirectory(forge.client, {
        members: [{ ...ada, email: 'private-person@@example.test' }],
        groups: [],
      }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(TypeError)
      expect(String(error)).not.toContain('private-person')
    })
  })
})
