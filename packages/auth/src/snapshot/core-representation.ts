import {
  type Delegation,
  flag,
  identifier,
  integer,
  type Organization,
  organization,
  role,
  type SessionIdentity,
  sessionIdentity,
  text,
  unavailable,
} from './core-rows'

type Row = Record<string, unknown>

function representationLive(
  enabled: boolean,
  row: Delegation['row'],
  actor: SessionIdentity,
  org: Organization | null,
  actorMembershipRole: string | null,
  targetActive: boolean,
  targetPlatformUserId: unknown,
) {
  return (
    enabled &&
    row.actorUserId === actor.subject &&
    row.subjectUserId !== actor.subject &&
    targetActive &&
    org?.id === row.organizationId &&
    org.status === 'active' &&
    (actorMembershipRole === 'owner' || actorMembershipRole === 'admin') &&
    org.role !== null &&
    org.role !== 'owner' &&
    org.role !== 'admin' &&
    targetPlatformUserId === null
  )
}

function terminalReason(stored: unknown, expiresAt: number, now: number, live: boolean) {
  if (stored !== null && stored !== 'expired' && stored !== 'revoked') throw unavailable()
  return stored ?? (expiresAt <= now ? 'expired' : live ? null : 'revoked')
}

export function decodeRepresentation(data: Row | null, now: number) {
  if (!data || flag(data.actor_disabled) || integer(data.session_expiry) < now)
    return { enabled: false, delegation: null }
  const enabled = data.app_enabled === null ? false : flag(data.app_enabled)
  if (data.id === null) return { enabled, delegation: null }

  const actor = sessionIdentity(identifier(data.actor), data.session_id, data.actor_email)
  const appId = identifier(data.app_id)
  const row = Object.freeze({
    id: identifier(data.id),
    sessionId: actor.sessionId,
    actorUserId: identifier(data.actor_user_id),
    subjectUserId: identifier(data.target_id),
    organizationId: identifier(data.organization_id),
    mode: 'read' as const,
    createdAt: integer(data.created_at),
  })
  identifier(data.actor_member_id)
  identifier(data.subject_member_id)
  const expiresAt = integer(data.expires_at)
  const readTime = integer(data.read_time)
  const storedReason = data.ended_reason
  const org = organization(data, data.target_membership_role)
  const actorMembershipRole =
    data.actor_membership_role === null ? null : identifier(data.actor_membership_role)
  const actorPlatformRole = role(data.actor_platform_role)
  const targetPlatformRole = role(data.target_platform_role)
  const targetActive = data.target_disabled !== null && !flag(data.target_disabled)
  const live = representationLive(
    enabled && integer(data.session_expiry) > readTime,
    row,
    actor,
    org,
    actorMembershipRole,
    targetActive,
    data.target_platform_user_id,
  )
  const endedReason = terminalReason(storedReason, expiresAt, readTime, live)
  const eligible = endedReason === null
  const delegation: Delegation = Object.freeze({
    actor,
    row,
    organization: org,
    actorMembershipRole,
    actorPlatformRole,
    targetPlatformRole,
    targetActive,
    permission: true,
    eligible,
    actorProfile: eligible
      ? Object.freeze({ name: text(data.actor_name), email: text(data.actor_email) })
      : null,
    targetProfile: eligible
      ? Object.freeze({ name: text(data.target_name), email: text(data.target_email) })
      : null,
    representation: Object.freeze({ appId, expiresAt, endedReason }),
  })
  return { enabled, delegation, needsEnd: storedReason === null && endedReason !== null }
}
