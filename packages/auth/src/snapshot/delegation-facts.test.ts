import { describe, expect, it } from 'vitest'
import { decodeRepresentation } from './core-representation'
import { decodeImpersonation } from './core-rows'

const now = 1
const row = {
  actor: 'actor',
  session_id: 'session',
  actor_email: 'actor@example.test',
  actor_name: 'Actor',
  actor_disabled: 0,
  session_expiry: 100,
  id: 'delegation',
  actor_user_id: 'actor',
  target_id: 'target',
  organization_id: 'org',
  created_at: 1,
  mode: 'write',
  org_id: 'org',
  org_kind: 'client',
  org_status: 'active',
  target_membership_role: 'reader',
  actor_membership_role: 'owner',
  actor_platform_role: 'staff',
  target_platform_role: null,
  target_disabled: 0,
  target_name: 'Target',
  target_email: 'target@example.test',
  permit_read: 1,
  permit_write: 0,
  app_enabled: 1,
  app_id: 'app',
  actor_member_id: 'member-actor',
  subject_member_id: 'member-target',
  expires_at: 100,
  read_time: 1,
  ended_reason: null,
  target_platform_user_id: null,
}

describe('delegation facts', () => {
  it('shares aliased columns without sharing mode or eligibility', () => {
    const v1 = decodeImpersonation(row, now).delegation
    const representation = decodeRepresentation(row, now).delegation
    expect(v1).not.toBeNull()
    expect(representation).not.toBeNull()
    if (!(v1 && representation)) return

    expect(v1.row.mode).toBe('write')
    expect(representation.row.mode).toBe('read')
    expect(representation.row).toMatchObject({
      id: v1.row.id,
      sessionId: v1.row.sessionId,
      actorUserId: v1.row.actorUserId,
      subjectUserId: v1.row.subjectUserId,
      organizationId: v1.row.organizationId,
      createdAt: v1.row.createdAt,
    })
    expect(representation.actor).toEqual(v1.actor)
    expect(representation.organization).toEqual(v1.organization)
    expect(representation.actorMembershipRole).toBe(v1.actorMembershipRole)
    expect(representation.actorPlatformRole).toBe('staff')
    expect(representation.targetPlatformRole).toBeNull()
    expect(representation.targetActive).toBe(true)
    expect(v1.permission).toBe(false)
    expect(v1.eligible).toBe(false)
    expect(v1.actorProfile).toBeNull()
    expect(representation.permission).toBe(true)
    expect(representation.eligible).toBe(true)
    expect(representation.actorProfile).toEqual({
      name: 'Actor',
      email: 'actor@example.test',
    })
    expect(representation.representation).toEqual({
      appId: 'app',
      expiresAt: 100,
      endedReason: null,
    })
    expect(v1).not.toHaveProperty('representation')
  })
})
