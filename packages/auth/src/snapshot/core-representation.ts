import {
  type Delegation,
  delegationFacts,
  flag,
  identifier,
  integer,
  type Organization,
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
  const facts = delegationFacts(data, actor, 'read')
  identifier(data.actor_member_id)
  identifier(data.subject_member_id)
  const expiresAt = integer(data.expires_at)
  const readTime = integer(data.read_time)
  const storedReason = data.ended_reason
  const live = representationLive(
    enabled && integer(data.session_expiry) > readTime,
    facts.row,
    actor,
    facts.organization,
    facts.actorMembershipRole,
    facts.targetActive,
    data.target_platform_user_id,
  )
  const endedReason = terminalReason(storedReason, expiresAt, readTime, live)
  const eligible = endedReason === null
  const delegation: Delegation = Object.freeze({
    ...facts,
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
