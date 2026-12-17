import * as z from 'zod'
import { externalTypePattern, isDotSegment, validKeyString } from './keys'
import type { ForgeAffiliation } from './schemas'
import type { ForgeGroupKey } from './types'

/** One active member the App projects onto its directory source. */
export interface ForgeProjectedMember {
  /** OIDC subject of the member on this source, case-sensitive. */
  subject: string
  /** Display name. Trimmed, then 1–100 code points. */
  name: string
  /** Metadata only, never used to match accounts. Omitted or `null` stores no email. */
  email?: string | null
  affiliation: ForgeAffiliation
}

/** One active group the App projects onto its directory source. */
export interface ForgeProjectedGroup {
  externalType: string
  externalId: string
  /** Display name. Trimmed, then 1–100 code points. */
  name: string
  /** 1–32 lowercase letters, digits or interior hyphens. Omitted or `null` for none. */
  kind?: string | null
  /** Immutable once the group exists: Forge refuses a change. */
  affiliation: ForgeAffiliation
  /** Slug Forge tries when it creates the group; never applied to an existing group. */
  slugHint?: string
  /**
   * Flat set of member subjects; the App resolves any hierarchy first. Duplicates collapse,
   * and the set holds at most 5,000 subjects.
   */
  members: readonly string[]
}

/** The whole desired directory: every active member and group, nothing else. */
export interface ForgeDirectorySnapshot {
  members: readonly ForgeProjectedMember[]
  groups: readonly ForgeProjectedGroup[]
}

/** A member to push incrementally, with the status it must reach. */
export type ForgeMemberChange = ForgeProjectedMember & { status: 'active' | 'removed' }

/** A group to push incrementally. Archiving ignores `members` and `slugHint`. */
export type ForgeGroupChange = ForgeProjectedGroup & { status: 'active' | 'archived' }

const maxSetSize = 5000
// Forge refuses a `PUT` body over 256 KiB with `413`.
const maxBodyBytes = 256 * 1024
const utf8 = new TextEncoder()
const kindPattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/

const affiliation = z.enum(['internal', 'external'])
// Forge trims names before checking them, so the trimmed value is what it stores and returns.
const name = z
  .string()
  .trim()
  .refine((value) => validKeyString(value, 100), 'Invalid name')
const subject = z
  .string()
  .refine((value) => validKeyString(value, 255) && !isDotSegment(value), 'Invalid subject')
const externalType = z.string().regex(externalTypePattern, 'Invalid external type')
const externalId = z
  .string()
  .refine((value) => validKeyString(value, 256) && !isDotSegment(value), 'Invalid external ID')
const subjectSet = z
  .array(subject)
  .transform((subjects) => [...new Set(subjects)])
  .refine((subjects) => subjects.length <= maxSetSize, `More than ${maxSetSize} subjects`)
  .refine(
    (subjects) => utf8.encode(JSON.stringify({ subjects })).byteLength <= maxBodyBytes,
    'Member set larger than the 256 KiB request limit',
  )

const emailSchema = z.email()
const memberSchema = z.strictObject({
  subject,
  name,
  email: emailSchema.nullish().transform((value) => value ?? null),
  affiliation,
})
const groupSchema = z.strictObject({
  externalType,
  externalId,
  name,
  kind: z
    .string()
    .regex(kindPattern, 'Invalid kind')
    .nullish()
    .transform((value) => value ?? null),
  affiliation,
  slugHint: z.string().optional(),
  members: subjectSet,
})
const snapshotSchema = z.strictObject({
  members: z.array(memberSchema),
  groups: z.array(groupSchema),
})
const memberChangeSchema = memberSchema.extend({ status: z.enum(['active', 'removed']) })
// Archiving sends neither the member set nor the slug hint, so only their types are checked.
const groupChangeSchema = z.discriminatedUnion('status', [
  groupSchema.extend({ status: z.literal('active') }),
  groupSchema.extend({
    status: z.literal('archived'),
    slugHint: z.string().optional(),
    members: z.array(z.string()),
  }),
])
const groupKeySchema = z.strictObject({ externalType, externalId })
const externalTypesSchema = z.array(externalType)

export type ParsedMember = z.output<typeof memberSchema>
export type ParsedGroup = z.output<typeof groupSchema>

export interface ParsedSnapshot {
  members: ReadonlyMap<string, ParsedMember>
  /** Keyed by {@link groupId}. */
  groups: ReadonlyMap<string, ParsedGroup>
}

/** Map key of a group binding. An external type never holds `/`, so the key is unambiguous. */
export function groupId(key: ForgeGroupKey): string {
  return `${key.externalType}/${key.externalId}`
}

function invalid(what: string, path: string, message: string): never {
  // Paths and rule names only: never echo a projected value, which may be personal data.
  throw new TypeError(`Invalid ${what} at ${path || '(root)'}: ${message}`)
}

function parse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const [issue] = result.error.issues as [z.core.$ZodIssue]
  // An unknown key may itself be personal data, such as an object keyed by email.
  const message = issue.code === 'unrecognized_keys' ? 'Unknown field' : issue.message
  return invalid(what, issue.path.join('.'), message)
}

/**
 * A name the directory API accepts, from one Forge stored through another path (such as OIDC
 * admission): trimmed, without NUL or lone surrogates, cut to 100 code points, else `fallback`.
 */
export function writableName(stored: string, fallback: string): string {
  const points = [...stored.trim()].filter((point) => validKeyString(point, 1))
  return points.slice(0, 100).join('').trim() || fallback
}

/** A stored email the directory API accepts, else `null`: email is metadata only. */
export function writableEmail(stored: string | null): string | null {
  return emailSchema.safeParse(stored).success ? stored : null
}

const snapshotWhat = 'Forge directory snapshot'

/**
 * Validates a whole snapshot: shapes, unique subjects and group keys, group members that are
 * snapshot members of the group's affiliation (Forge lists no other), and group types inside
 * `scope` when one is set.
 */
export function parseSnapshot(
  snapshot: unknown,
  scope: ReadonlySet<string> | null,
): ParsedSnapshot {
  const parsed = parse(snapshotSchema, snapshot, snapshotWhat)
  const members = new Map<string, ParsedMember>()
  parsed.members.forEach((member, index) => {
    if (members.has(member.subject))
      invalid(snapshotWhat, `members.${index}.subject`, 'Duplicate subject')
    members.set(member.subject, member)
  })
  const groups = new Map<string, ParsedGroup>()
  parsed.groups.forEach((group, index) => {
    const at = `groups.${index}`
    const id = groupId(group)
    if (groups.has(id)) invalid(snapshotWhat, at, 'Duplicate external type and ID')
    if (scope !== null && !scope.has(group.externalType))
      invalid(snapshotWhat, `${at}.externalType`, 'Outside externalTypes')
    for (const subject of group.members) {
      const member = members.get(subject)
      if (member === undefined) invalid(snapshotWhat, `${at}.members`, 'Subject not in members')
      if (member.affiliation !== group.affiliation)
        invalid(snapshotWhat, `${at}.members`, 'Member affiliation differs from the group')
    }
    groups.set(id, group)
  })
  return { members, groups }
}

export const parseExternalTypes = (value: unknown): ReadonlySet<string> =>
  new Set(parse(externalTypesSchema, value, 'externalTypes'))
export const parseMemberChange = (value: unknown) =>
  parse(memberChangeSchema, value, 'Forge member change')
export const parseGroupChange = (value: unknown) =>
  parse(groupChangeSchema, value, 'Forge group change')
export const parseGroupKey = (value: unknown): ForgeGroupKey =>
  parse(groupKeySchema, value, 'Forge group key')
export const parseSubjectSet = (value: unknown): string[] =>
  parse(subjectSet, value, 'Forge group members')
