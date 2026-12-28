import { listMembershipRoles } from '@kit/auth/repos/orgs'
import { type Audience, canViewTask } from '@kit/tasks'
import type { KitDb } from '../lib/db-type'

export function resolveAudience(input: { orgRole?: string | null }): Audience {
  // reader ≈ external portal principal for dogfood IDOR matrix
  if (input.orgRole === 'reader') return 'external'
  return 'staff'
}

/** Members of `orgId` in `userIds` who can view `visibility`, in input order. One role query. */
export async function taskViewers(
  db: KitDb,
  orgId: string,
  userIds: readonly string[],
  visibility: 'internal' | 'shared',
): Promise<string[]> {
  const roles = new Map(
    (await listMembershipRoles(db, orgId, userIds)).map(({ userId, role }) => [userId, role]),
  )
  const recipients: string[] = []
  for (const userId of userIds) {
    const role = roles.get(userId)
    if (role !== undefined && canViewTask({ visibility }, resolveAudience({ orgRole: role })))
      recipients.push(userId)
  }
  return recipients
}
