import type {
  ForgeGroupMembersOperation,
  ForgeGroupOperation,
  ForgeMemberOperation,
} from './operations'
import {
  type ParsedGroup,
  type ParsedMember,
  type ParsedSnapshot,
  writableEmail,
  writableName,
} from './projection'
import type { ForgeDirectoryGroup, ForgeDirectoryMember } from './schemas'

/** One write of the diff, with the change it makes. */
export type ForgeReconcileStep =
  | {
      change: 'createMember' | 'updateMember' | 'reactivateMember' | 'removeMember'
      operation: ForgeMemberOperation
    }
  | {
      change: 'createGroup' | 'updateGroup' | 'reactivateGroup' | 'archiveGroup'
      operation: ForgeGroupOperation
    }
  | { change: 'replaceGroupMembers'; operation: ForgeGroupMembersOperation }

export interface RemoteState {
  members: ReadonlyMap<string, ForgeDirectoryMember>
  groups: ReadonlyMap<string, ForgeDirectoryGroup>
  /** Member sets of the snapshot's remote active groups. */
  groupMembers: ReadonlyMap<string, ReadonlySet<string>>
}

/** Step 1: members first, since a member set may only name active members. */
function memberStep(
  member: ParsedMember,
  current: ForgeDirectoryMember | undefined,
): ForgeReconcileStep | null {
  const { subject, name, email, affiliation } = member
  const operation: ForgeMemberOperation = {
    kind: 'upsertMember',
    subject,
    input: { name, email, affiliation, status: 'active' },
  }
  if (current === undefined) return { change: 'createMember', operation }
  if (current.status !== 'active') return { change: 'reactivateMember', operation }
  const changed =
    current.name !== name || current.email !== email || current.affiliation !== affiliation
  return changed ? { change: 'updateMember', operation } : null
}

/** Step 2: groups, before their member sets. `slugHint` only matters at creation. */
function groupStep(
  group: ParsedGroup,
  current: ForgeDirectoryGroup | undefined,
): ForgeReconcileStep | null {
  const { externalType, externalId, name, kind, affiliation } = group
  const operation: ForgeGroupOperation = {
    kind: 'upsertGroup',
    externalType,
    externalId,
    input: { name, kind, affiliation, status: 'active' },
  }
  if (current === undefined) {
    if (group.slugHint !== undefined) operation.input.slugHint = group.slugHint
    return { change: 'createGroup', operation }
  }
  if (current.status !== 'active') return { change: 'reactivateGroup', operation }
  const changed =
    current.name !== name || current.kind !== kind || current.affiliation !== affiliation
  return changed ? { change: 'updateGroup', operation } : null
}

/** The minimal ordered writes that move `remote` to `desired`. */
export function plan(
  desired: ParsedSnapshot,
  remote: RemoteState,
  scope: ReadonlySet<string> | null,
): ForgeReconcileStep[] {
  const steps: ForgeReconcileStep[] = []
  for (const member of desired.members.values()) {
    const step = memberStep(member, remote.members.get(member.subject))
    if (step) steps.push(step)
  }
  for (const [id, group] of desired.groups) {
    const step = groupStep(group, remote.groups.get(id))
    if (step) steps.push(step)
  }

  memberSetSteps(desired, remote, steps)
  return retireSteps(desired, remote, scope, steps)
}

/** Step 3, appended to `steps`. */
function memberSetSteps(
  desired: ParsedSnapshot,
  remote: RemoteState,
  steps: ForgeReconcileStep[],
): void {
  // 3. Member sets that differ. A new or reactivated group starts empty. Forge itself drops a
  // member from the set when step 1 changes their affiliation or step 5 removes them, so only
  // subjects that stay active with the group's stored affiliation count as current.
  for (const [id, { externalType, externalId, members }] of desired.groups) {
    const stored = remote.groups.get(id)?.affiliation
    const current = new Set<string>()
    for (const subject of remote.groupMembers.get(id) ?? [])
      if (desired.members.get(subject)?.affiliation === stored) current.add(subject)
    if (current.size === members.length && members.every((subject) => current.has(subject)))
      continue
    steps.push({
      change: 'replaceGroupMembers',
      operation: { kind: 'replaceGroupMembers', externalType, externalId, subjects: members },
    })
  }
}

/** Steps 4 and 5, appended to `steps`: what the snapshot dropped, once nothing needs it. */
function retireSteps(
  desired: ParsedSnapshot,
  remote: RemoteState,
  scope: ReadonlySet<string> | null,
  steps: ForgeReconcileStep[],
): ForgeReconcileStep[] {
  // 4. Archive active groups the snapshot dropped, inside the owned external types only.
  for (const [id, { binding, name, kind, affiliation, status }] of remote.groups) {
    if (status !== 'active' || desired.groups.has(id)) continue
    if (scope !== null && !scope.has(binding.externalType)) continue
    const { externalType, externalId } = binding
    steps.push({
      change: 'archiveGroup',
      operation: {
        kind: 'upsertGroup',
        externalType,
        externalId,
        input: {
          name: writableName(name, 'Archived group'),
          kind,
          affiliation,
          status: 'archived',
        },
      },
    })
  }

  // 5. Remove active members the snapshot dropped, keeping their stored metadata. A record
  // admitted through OIDC may hold a name or email this API refuses: send a writable one, so
  // the removal cannot fail on metadata and leave the member's access in place.
  for (const { subject, name, email, affiliation, status } of remote.members.values()) {
    if (status !== 'active' || desired.members.has(subject)) continue
    steps.push({
      change: 'removeMember',
      operation: {
        kind: 'upsertMember',
        subject,
        input: {
          name: writableName(name, 'Removed member'),
          email: writableEmail(email),
          affiliation,
          status: 'removed',
        },
      },
    })
  }

  return steps
}
