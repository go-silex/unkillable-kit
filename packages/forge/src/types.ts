import type {
  ForgeAffiliation,
  ForgeDirectoryGroup,
  ForgeDirectoryMember,
  ForgeGroupPage,
  ForgeGroupStatus,
  ForgeMemberPage,
  ForgeMemberWriteStatus,
  ForgeReplaceGroupMembersResult,
  ForgeReplaceMemberGroupsResult,
  ForgeSubjectPage,
  ForgeUpsertGroupResult,
  ForgeUpsertMemberResult,
} from './schemas'

/** The subset of `fetch` the client calls. */
export type ForgeFetch = (input: string, init: RequestInit) => Promise<Response>

export interface ForgeDirectoryClientOptions {
  /** Manage origin of the Forge instance, e.g. `https://manage.example.com`. HTTPS except loopback. */
  manageOrigin: string
  /** Case-sensitive ID of the directory-enabled OIDC provider. */
  providerId: string
  /** The source's `DIRECTORY_<ID>_TOKEN` bearer value. Never echoed in errors. */
  token: string
  fetch?: ForgeFetch
  /**
   * Wait before each retry of a network failure or `5xx`. The length bounds the retries
   * (at most 5); `[]` disables them. Default `[200, 1000]`.
   */
  retryDelaysMs?: readonly number[]
  /** Injected wait, for tests. Default `setTimeout`. */
  sleep?: (ms: number) => Promise<void>
  /** Pages a `listAll*` walk may read before failing with `pagination_limit`. Default 1000. */
  maxPages?: number
}

/** `all` selects every listed status of that operation. It is not itself a status. */
export type ForgeMemberStatusFilter = 'all' | ForgeMemberWriteStatus
export type ForgeGroupStatusFilter = 'all' | ForgeGroupStatus

export interface ForgePageOptions {
  /** Opaque `nextCursor` from the previous page of the same endpoint and filters. */
  cursor?: string
  limit?: number
}

export interface ForgeListMembersOptions extends ForgePageOptions {
  status?: ForgeMemberStatusFilter
}

export interface ForgeListGroupsOptions extends ForgePageOptions {
  externalType?: string
  status?: ForgeGroupStatusFilter
}

export interface ForgeMemberInput {
  name: string
  /** Metadata only. Omitting it clears the stored email. */
  email?: string | null
  affiliation: ForgeAffiliation
  status: ForgeMemberWriteStatus
}

export interface ForgeGroupInput {
  name: string
  kind?: string | null
  affiliation: ForgeAffiliation
  /** Used only when the group is created. */
  slugHint?: string
  status: ForgeGroupStatus
}

export interface ForgeGroupKey {
  externalType: string
  externalId: string
}

export interface ForgeDirectoryClient {
  listMembers(options?: ForgeListMembersOptions): Promise<ForgeMemberPage>
  listAllMembers(
    options?: Omit<ForgeListMembersOptions, 'cursor'>,
  ): AsyncGenerator<ForgeDirectoryMember>
  upsertMember(subject: string, input: ForgeMemberInput): Promise<ForgeUpsertMemberResult>
  listGroups(options?: ForgeListGroupsOptions): Promise<ForgeGroupPage>
  listAllGroups(
    options?: Omit<ForgeListGroupsOptions, 'cursor'>,
  ): AsyncGenerator<ForgeDirectoryGroup>
  listGroupMembers(
    externalType: string,
    externalId: string,
    options?: ForgePageOptions,
  ): Promise<ForgeSubjectPage>
  listAllGroupMembers(
    externalType: string,
    externalId: string,
    options?: Omit<ForgePageOptions, 'cursor'>,
  ): AsyncGenerator<string>
  upsertGroup(
    externalType: string,
    externalId: string,
    input: ForgeGroupInput,
  ): Promise<ForgeUpsertGroupResult>
  /** Replaces the whole membership set of an active group; `[]` clears it. */
  replaceGroupMembers(
    externalType: string,
    externalId: string,
    subjects: readonly string[],
  ): Promise<ForgeReplaceGroupMembersResult>
  /** Replaces the member's whole set of this source's bound groups; `[]` clears it. */
  replaceMemberGroups(
    subject: string,
    groups: readonly ForgeGroupKey[],
  ): Promise<ForgeReplaceMemberGroupsResult>
}
