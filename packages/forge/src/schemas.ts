import * as z from 'zod'

// Response shapes of the Directory Sync API (unkill-forge ADR-0001 § 3). Every object is strict:
// an undocumented field is a contract change, reported instead of silently accepted.

const affiliation = z.enum(['internal', 'external'])
const role = z.enum(['admin', 'member'])
const count = z.number().int().nonnegative()
const cursor = z.string().min(1).nullable()

const binding = z.strictObject({
  source: z.string(),
  externalType: z.string(),
  externalId: z.string(),
  lastSyncedAt: count,
})

const memberSchema = z.strictObject({
  memberId: z.string(),
  subject: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  affiliation,
  status: z.enum(['active', 'removed', 'pending']),
  role,
})

const groupSchema = z.strictObject({
  groupId: z.string(),
  slug: z.string(),
  name: z.string(),
  kind: z.string().nullable(),
  affiliation,
  status: z.enum(['active', 'archived']),
  binding,
  memberCount: count,
})

export const memberPageSchema = z.strictObject({
  members: z.array(memberSchema),
  nextCursor: cursor,
})
export const groupPageSchema = z.strictObject({ groups: z.array(groupSchema), nextCursor: cursor })
export const subjectPageSchema = z.strictObject({
  subjects: z.array(z.string()),
  nextCursor: cursor,
})

export const upsertMemberResultSchema = z.union([
  z.strictObject({
    memberId: z.string(),
    subject: z.string(),
    name: z.string(),
    affiliation,
    status: z.enum(['active', 'removed']),
    role,
    created: z.boolean(),
  }),
  z.strictObject({
    memberId: z.null(),
    subject: z.string(),
    status: z.literal('removed'),
    created: z.literal(false),
  }),
])

export const upsertGroupResultSchema = z.union([
  z.strictObject({
    groupId: z.string(),
    slug: z.string(),
    name: z.string(),
    kind: z.string().nullable(),
    affiliation,
    status: z.enum(['active', 'archived']),
    binding,
    created: z.boolean(),
  }),
  z.strictObject({ archived: z.literal(true), created: z.literal(false) }),
])

export const replaceGroupMembersResultSchema = z.strictObject({
  groupId: z.string(),
  slug: z.string(),
  added: count,
  removed: count,
  total: count,
})

export const replaceMemberGroupsResultSchema = z.strictObject({
  memberId: z.string(),
  subject: z.string(),
  added: count,
  removed: count,
  total: count,
})

export const errorBodySchema = z.strictObject({
  error: z.strictObject({ code: z.string().min(1), message: z.string() }),
})

export type ForgeAffiliation = z.infer<typeof affiliation>
export type ForgeDirectoryMember = z.infer<typeof memberSchema>
export type ForgeDirectoryGroup = z.infer<typeof groupSchema>
export type ForgeGroupBinding = z.infer<typeof binding>
export type ForgeMemberPage = z.infer<typeof memberPageSchema>
export type ForgeGroupPage = z.infer<typeof groupPageSchema>
export type ForgeSubjectPage = z.infer<typeof subjectPageSchema>
export type ForgeUpsertMemberResult = z.infer<typeof upsertMemberResultSchema>
export type ForgeUpsertGroupResult = z.infer<typeof upsertGroupResultSchema>
export type ForgeReplaceGroupMembersResult = z.infer<typeof replaceGroupMembersResultSchema>
export type ForgeReplaceMemberGroupsResult = z.infer<typeof replaceMemberGroupsResultSchema>
