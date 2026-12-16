import { type ForgeSyncErrorHandler, type ForgeSyncOperation, notify, perform } from './operations'
import {
  type ForgeGroupChange,
  type ForgeMemberChange,
  parseGroupChange,
  parseGroupKey,
  parseMemberChange,
  parseSubjectSet,
} from './projection'
import type { ForgeDirectoryClient, ForgeGroupKey } from './types'

export interface ForgeSyncOptions {
  /** Receives every failure; the helper itself never throws or rejects. */
  onError?: ForgeSyncErrorHandler
}

/** Sends one write; `false` after reporting its failure. */
async function attempt(
  client: ForgeDirectoryClient,
  operation: ForgeSyncOperation,
  onError: ForgeSyncErrorHandler | undefined,
): Promise<boolean> {
  try {
    await perform(client, operation)
    return true
  } catch (error) {
    notify(onError, error, operation)
    return false
  }
}

/** Validates without throwing: `null` after reporting the `TypeError`. */
function validate<T>(parse: () => T, onError: ForgeSyncErrorHandler | undefined): T | null {
  try {
    return parse()
  } catch (error) {
    notify(onError, error)
    return null
  }
}

/**
 * Pushes one member's state: `active` creates, updates or reactivates it, `removed` removes it
 * and revokes its Forge credentials. Resolves `true` when Forge accepted the write; never rejects.
 */
export async function syncMemberChange(
  client: ForgeDirectoryClient,
  change: ForgeMemberChange,
  options: ForgeSyncOptions = {},
): Promise<boolean> {
  const member = validate(() => parseMemberChange(change), options.onError)
  if (member === null) return false
  const { subject, ...input } = member
  return attempt(client, { kind: 'upsertMember', subject, input }, options.onError)
}

/**
 * Pushes one group's state. `active` upserts the group, then replaces its member set, since a
 * reactivated group comes back empty; the set is skipped when the upsert fails. `archived`
 * archives it, which clears its memberships. Resolves `true` when every write succeeded; never
 * rejects.
 */
export async function syncGroupChange(
  client: ForgeDirectoryClient,
  change: ForgeGroupChange,
  options: ForgeSyncOptions = {},
): Promise<boolean> {
  const group = validate(() => parseGroupChange(change), options.onError)
  if (group === null) return false
  const { externalType, externalId, name, kind, affiliation, status } = group
  const input =
    status === 'active' && group.slugHint !== undefined
      ? { name, kind, affiliation, status, slugHint: group.slugHint }
      : { name, kind, affiliation, status }
  const upserted = await attempt(
    client,
    { kind: 'upsertGroup', externalType, externalId, input },
    options.onError,
  )
  if (!upserted || status === 'archived') return upserted
  return attempt(
    client,
    { kind: 'replaceGroupMembers', externalType, externalId, subjects: group.members },
    options.onError,
  )
}

/**
 * Replaces the member set of one active group; duplicates collapse and `[]` clears it. Every
 * subject must be an active member of the group's affiliation, or Forge refuses the whole set.
 * Resolves `true` when Forge accepted the write; never rejects.
 */
export async function syncGroupMembers(
  client: ForgeDirectoryClient,
  group: ForgeGroupKey,
  subjects: readonly string[],
  options: ForgeSyncOptions = {},
): Promise<boolean> {
  const target = validate(
    () => ({ ...parseGroupKey(group), subjects: parseSubjectSet(subjects) }),
    options.onError,
  )
  if (target === null) return false
  return attempt(client, { kind: 'replaceGroupMembers', ...target }, options.onError)
}

/**
 * Runs `task` after the caller's mutation without letting it fail that mutation: hands the
 * settled promise to `waitUntil` (bind it, e.g. `(p) => ctx.waitUntil(p)`) and reports any
 * throw or rejection, including from `waitUntil` itself, to `onError`. Returns at once.
 */
export function runForgeSyncBestEffort(
  waitUntil: (promise: Promise<void>) => unknown,
  task: () => unknown,
  onError: ForgeSyncErrorHandler,
): void {
  const settled = Promise.resolve()
    .then(task)
    .then(
      () => {},
      (error: unknown) => notify(onError, error),
    )
  try {
    Promise.resolve(waitUntil(settled)).catch((error: unknown) => notify(onError, error))
  } catch (error) {
    notify(onError, error)
  }
}
