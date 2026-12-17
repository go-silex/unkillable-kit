import {
  ForgeConflictError,
  type ForgeDirectoryClient,
  type ForgeDirectoryGroup,
  type ForgeDirectoryMember,
  type ForgeGroupInput,
  type ForgeMemberInput,
  ForgeNotFoundError,
  type ForgeSyncOperation,
  ForgeUnprocessableError,
} from '../index'

// In-memory model of one Forge directory source, following unkill-forge ADR-0001 § 3.
// Synthetic data only; it never touches the network.

type Write = ForgeSyncOperation
type Fault = (write: Write) => Error | undefined

interface Group {
  record: ForgeDirectoryGroup
  members: Set<string>
}

const groupKey = (type: string, id: string) => `${type}/${id}`

async function* items<T>(values: T[]): AsyncGenerator<T> {
  for (const value of values) yield value
}

export function createFakeForge() {
  const members = new Map<string, ForgeDirectoryMember>()
  const groups = new Map<string, Group>()
  const writes: Write[] = []
  const faults: Fault[] = []
  let readFault: Error | undefined
  let ids = 0

  function write(operation: Write) {
    writes.push(operation)
    for (const fault of faults) {
      const error = fault(operation)
      if (error) throw error
    }
  }

  function read() {
    if (readFault) throw readFault
  }

  function dropMemberships(subject: string, keep?: (group: Group) => boolean) {
    for (const group of groups.values()) if (!keep?.(group)) group.members.delete(subject)
  }

  // Forge lists only active same-source humans of the group's affiliation.
  function listed(group: Group) {
    return [...group.members]
      .filter((subject) => {
        const member = members.get(subject)
        return member?.status === 'active' && member.affiliation === group.record.affiliation
      })
      .sort()
  }

  function remove(member: ForgeDirectoryMember) {
    const activeAdmin = (m: ForgeDirectoryMember) => m.role === 'admin' && m.status === 'active'
    if (activeAdmin(member) && [...members.values()].filter(activeAdmin).length === 1)
      throw new ForgeConflictError('PUT', 409, 'last_admin_protected', null)
    member.status = 'removed'
    dropMemberships(member.subject)
  }

  const client: ForgeDirectoryClient = {
    listMembers: () => Promise.reject(new Error('unused')),
    listGroups: () => Promise.reject(new Error('unused')),
    listGroupMembers: () => Promise.reject(new Error('unused')),
    replaceMemberGroups: () => Promise.reject(new Error('unused')),

    async *listAllMembers() {
      read()
      yield* items([...members.values()].sort((a, b) => (a.subject < b.subject ? -1 : 1)))
    },
    async *listAllGroups() {
      read()
      yield* items([...groups.values()].map((group) => group.record))
    },
    async *listAllGroupMembers(type, id) {
      read()
      const group = groups.get(groupKey(type, id))
      if (!group) throw new ForgeNotFoundError('GET', 404, 'not_found', null)
      yield* items(group.record.status === 'active' ? listed(group) : [])
    },

    async upsertMember(subject, input: ForgeMemberInput) {
      write({ kind: 'upsertMember', subject, input })
      const current = members.get(subject)
      if (input.status === 'removed') {
        if (!current) return { memberId: null, subject, status: 'removed', created: false }
        remove(current)
      } else if (current) {
        if (current.affiliation !== input.affiliation)
          dropMemberships(subject, (group) => group.record.affiliation === input.affiliation)
        Object.assign(current, { status: 'active' })
      }
      const record: ForgeDirectoryMember = current ?? {
        memberId: `m_${++ids}`,
        subject,
        name: '',
        email: null,
        affiliation: input.affiliation,
        status: 'active',
        role: 'member',
      }
      Object.assign(record, {
        name: input.name.trim(),
        email: input.email ?? null,
        affiliation: input.affiliation,
      })
      members.set(subject, record)
      const { email: _, ...result } = record
      return { ...result, status: record.status as 'active' | 'removed', created: !current }
    },

    async upsertGroup(type, id, input: ForgeGroupInput) {
      write({ kind: 'upsertGroup', externalType: type, externalId: id, input })
      const key = groupKey(type, id)
      const current = groups.get(key)
      if (current && current.record.affiliation !== input.affiliation)
        throw new ForgeConflictError('PUT', 409, 'affiliation_immutable', null)
      if (!current && input.status === 'archived') return { archived: true, created: false }
      const group = current ?? {
        record: {
          groupId: `g_${++ids}`,
          slug: input.slugHint ?? `${type}-${id}`,
          name: '',
          kind: null,
          affiliation: input.affiliation,
          status: 'active',
          binding: { source: 'team', externalType: type, externalId: id, lastSyncedAt: 0 },
          memberCount: 0,
        },
        members: new Set<string>(),
      }
      Object.assign(group.record, {
        name: input.name.trim(),
        kind: input.kind ?? null,
        status: input.status,
      })
      if (input.status === 'archived') group.members.clear()
      groups.set(key, group)
      return { ...group.record, created: !current }
    },

    async replaceGroupMembers(type, id, subjects) {
      write({ kind: 'replaceGroupMembers', externalType: type, externalId: id, subjects })
      const group = groups.get(groupKey(type, id))
      if (!group) throw new ForgeNotFoundError('PUT', 404, 'not_found', null)
      if (group.record.status === 'archived')
        throw new ForgeConflictError('PUT', 409, 'group_archived', null)
      for (const subject of subjects) {
        const member = members.get(subject)
        if (member?.status !== 'active')
          throw new ForgeUnprocessableError('PUT', 422, 'unprocessable', null)
        if (member.affiliation !== group.record.affiliation)
          throw new ForgeConflictError('PUT', 409, 'affiliation_mismatch', null)
      }
      const before = group.members
      group.members = new Set(subjects)
      return {
        groupId: group.record.groupId,
        slug: group.record.slug,
        added: [...group.members].filter((s) => !before.has(s)).length,
        removed: [...before].filter((s) => !group.members.has(s)).length,
        total: group.members.size,
      }
    },
  }

  // memberCount mirrors the listed set: active same-source humans of the group's affiliation.
  const countingClient: ForgeDirectoryClient = {
    ...client,
    async *listAllGroups(options) {
      for await (const record of client.listAllGroups(options)) {
        const group = groups.get(groupKey(record.binding.externalType, record.binding.externalId))
        yield {
          ...record,
          memberCount: record.status === 'active' && group ? listed(group).length : 0,
        }
      }
    },
  }

  return {
    client: countingClient,
    members,
    groups,
    writes,
    /** Fails every matching write with the returned error until removed. */
    fault(fault: Fault) {
      faults.push(fault)
      return () => faults.splice(faults.indexOf(fault), 1)
    },
    failReads(error: Error | undefined) {
      readFault = error
    },
    seedMember(member: Partial<ForgeDirectoryMember> & { subject: string }) {
      members.set(member.subject, {
        memberId: `m_${++ids}`,
        name: member.subject,
        email: null,
        affiliation: 'internal',
        status: 'active',
        role: 'member',
        ...member,
      })
    },
    seedGroup(
      group: Partial<ForgeDirectoryGroup> & { externalType: string; externalId: string },
      subjects: string[] = [],
    ) {
      const { externalType, externalId, ...rest } = group
      groups.set(groupKey(externalType, externalId), {
        record: {
          groupId: `g_${++ids}`,
          slug: `${externalType}-${externalId}`,
          name: externalId,
          kind: null,
          affiliation: 'internal',
          status: 'active',
          binding: { source: 'team', externalType, externalId, lastSyncedAt: 0 },
          memberCount: 0,
          ...rest,
        },
        members: new Set(subjects),
      })
    },
  }
}
