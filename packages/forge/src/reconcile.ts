import { ForgeConflictError, ForgeError } from './errors'
import { type ForgeSyncErrorHandler, notify, perform } from './operations'
import { type ForgeReconcileStep, plan, type RemoteState } from './plan'
import {
  type ForgeDirectorySnapshot,
  groupId,
  type ParsedSnapshot,
  parseExternalTypes,
  parseSnapshot,
} from './projection'
import type { ForgeDirectoryGroup, ForgeDirectoryMember } from './schemas'
import type { ForgeDirectoryClient, ForgeGroupKey } from './types'

export interface ForgeReconcileOptions {
  /** Read and diff only: send no write and return the writes a real run would send. */
  dryRun?: boolean
  /**
   * External types this snapshot owns. When set, every snapshot group must use one of them and
   * only remote groups of these types are archived; other types are left untouched. Omitted, the
   * snapshot owns every group binding of the source.
   */
  externalTypes?: readonly string[]
  /** Called once per failed write, after the run records it. */
  onError?: ForgeSyncErrorHandler
}

/** A write Forge refused or that could not complete. */
export interface ForgeReconcileIssue {
  step: ForgeReconcileStep
  /** `ForgeError.code`, or `unexpected_error` for any other failure. */
  code: string
  error: unknown
}

export interface ForgeReconcileReport {
  dryRun: boolean
  /** Every write the diff needs, in apply order. */
  planned: readonly ForgeReconcileStep[]
  /** Writes Forge accepted, in order. Empty on a dry run. */
  applied: readonly ForgeReconcileStep[]
  /** Subjects by change: planned on a dry run, applied otherwise. */
  members: {
    created: string[]
    updated: string[]
    reactivated: string[]
    removed: string[]
  }
  /** Groups by change: planned on a dry run, applied otherwise. */
  groups: {
    created: ForgeGroupKey[]
    updated: ForgeGroupKey[]
    reactivated: ForgeGroupKey[]
    archived: ForgeGroupKey[]
    membershipsReplaced: ForgeGroupKey[]
  }
  counts: { planned: number; applied: number; warnings: number; errors: number }
  /** Expected refusals that leave the rest consistent: `409 last_admin_protected`. */
  warnings: readonly ForgeReconcileIssue[]
  /** Every other failed write. */
  errors: readonly ForgeReconcileIssue[]
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = []
  for await (const item of items) all.push(item)
  return all
}

async function readRemote(
  client: ForgeDirectoryClient,
  desired: ParsedSnapshot,
): Promise<RemoteState> {
  const members = new Map<string, ForgeDirectoryMember>()
  for (const member of await collect(client.listAllMembers())) members.set(member.subject, member)
  const groups = new Map<string, ForgeDirectoryGroup>()
  for (const group of await collect(client.listAllGroups()))
    groups.set(groupId(group.binding), group)
  const groupMembers = new Map<string, ReadonlySet<string>>()
  for (const id of desired.groups.keys()) {
    const group = groups.get(id)
    // An archived group lists no member, and `memberCount` counts exactly what the walk returns.
    if (group?.status !== 'active' || group.memberCount === 0) continue
    const { externalType, externalId } = group.binding
    groupMembers.set(
      id,
      new Set(await collect(client.listAllGroupMembers(externalType, externalId))),
    )
  }
  return { members, groups, groupMembers }
}

function summarize(
  dryRun: boolean,
  planned: ForgeReconcileStep[],
  applied: ForgeReconcileStep[],
  warnings: ForgeReconcileIssue[],
  errors: ForgeReconcileIssue[],
): ForgeReconcileReport {
  const report: ForgeReconcileReport = {
    dryRun,
    planned,
    applied,
    members: { created: [], updated: [], reactivated: [], removed: [] },
    groups: { created: [], updated: [], reactivated: [], archived: [], membershipsReplaced: [] },
    counts: {
      planned: planned.length,
      applied: applied.length,
      warnings: warnings.length,
      errors: errors.length,
    },
    warnings,
    errors,
  }
  const { members, groups } = report
  for (const step of dryRun ? planned : applied) {
    if (step.operation.kind === 'upsertMember') {
      const lists = {
        createMember: members.created,
        updateMember: members.updated,
        reactivateMember: members.reactivated,
        removeMember: members.removed,
      }
      lists[step.change as keyof typeof lists].push(step.operation.subject)
    } else {
      const lists = {
        createGroup: groups.created,
        updateGroup: groups.updated,
        reactivateGroup: groups.reactivated,
        archiveGroup: groups.archived,
        replaceGroupMembers: groups.membershipsReplaced,
      }
      const { externalType, externalId } = step.operation
      lists[step.change as keyof typeof lists].push({ externalType, externalId })
    }
  }
  return report
}

/**
 * Converges the directory source to `snapshot`: reads every member, group and needed member set,
 * diffs, then writes in dependency order (members, groups, member sets, archives, removals).
 *
 * The snapshot is validated before any request; an invalid one throws a `TypeError`. A failed
 * read throws its `ForgeError` before any write, because a partial inventory must never drive
 * archiving or removal. A failed write is recorded and the run continues with the next one; a
 * later run retries whatever is still different. Writes are sequential.
 */
export async function reconcileForgeDirectory(
  client: ForgeDirectoryClient,
  snapshot: ForgeDirectorySnapshot,
  options: ForgeReconcileOptions = {},
): Promise<ForgeReconcileReport> {
  const scope =
    options.externalTypes === undefined ? null : parseExternalTypes(options.externalTypes)
  const desired = parseSnapshot(snapshot, scope)
  const remote = await readRemote(client, desired)
  const planned = plan(desired, remote, scope)
  const dryRun = options.dryRun === true
  if (dryRun) return summarize(true, planned, [], [], [])

  const applied: ForgeReconcileStep[] = []
  const warnings: ForgeReconcileIssue[] = []
  const errors: ForgeReconcileIssue[] = []
  for (const step of planned) {
    try {
      await perform(client, step.operation)
      applied.push(step)
    } catch (error) {
      const code = error instanceof ForgeError ? error.code : 'unexpected_error'
      const protectedAdmin = error instanceof ForgeConflictError && code === 'last_admin_protected'
      ;(protectedAdmin ? warnings : errors).push({ step, code, error })
      notify(options.onError, error, step.operation)
    }
  }
  return summarize(false, planned, applied, warnings, errors)
}
