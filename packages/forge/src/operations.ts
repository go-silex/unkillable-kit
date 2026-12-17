import type { ForgeDirectoryClient, ForgeGroupInput, ForgeMemberInput } from './types'

/** `PUT /members/:subject`. Removal is an upsert with `status: 'removed'`. */
export interface ForgeMemberOperation {
  kind: 'upsertMember'
  subject: string
  input: ForgeMemberInput
}

/** `PUT /groups/:externalType/:externalId`. Archiving is an upsert with `status: 'archived'`. */
export interface ForgeGroupOperation {
  kind: 'upsertGroup'
  externalType: string
  externalId: string
  input: ForgeGroupInput
}

/** `PUT /groups/:externalType/:externalId/members` with the whole set. */
export interface ForgeGroupMembersOperation {
  kind: 'replaceGroupMembers'
  externalType: string
  externalId: string
  subjects: readonly string[]
}

/** One set-state write the sync sends to Forge. */
export type ForgeSyncOperation =
  | ForgeMemberOperation
  | ForgeGroupOperation
  | ForgeGroupMembersOperation

/**
 * Receives each failure of a best-effort sync: the thrown error (usually a `ForgeError`) and the
 * write that failed, when one did. A handler that throws or rejects is ignored.
 */
export type ForgeSyncErrorHandler = (error: unknown, operation?: ForgeSyncOperation) => unknown

export function perform(client: ForgeDirectoryClient, operation: ForgeSyncOperation) {
  switch (operation.kind) {
    case 'upsertMember':
      return client.upsertMember(operation.subject, operation.input)
    case 'upsertGroup':
      return client.upsertGroup(operation.externalType, operation.externalId, operation.input)
    case 'replaceGroupMembers':
      return client.replaceGroupMembers(
        operation.externalType,
        operation.externalId,
        operation.subjects,
      )
  }
}

const ignore = () => {}

/** Calls the handler without ever letting its failure, sync or async, reach the caller. */
export function notify(
  onError: ForgeSyncErrorHandler | undefined,
  error: unknown,
  operation?: ForgeSyncOperation,
): void {
  if (onError === undefined) return
  try {
    Promise.resolve(onError(error, operation)).catch(ignore)
  } catch {
    // A failing error handler must not break the sync or the mutation that started it.
  }
}
