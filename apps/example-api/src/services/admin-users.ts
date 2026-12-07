import type { PlatformRole } from '@kit/auth'
import * as orgsRepo from '@kit/auth/repos/orgs'
import * as platformRolesRepo from '@kit/auth/repos/platform-roles'
import { assertRateLimit } from '@kit/auth/repos/rate-limit'
import { AppError } from '@kit/core'
import type { EmailPort } from '@kit/email'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { schema } from '../db/schema'
import * as usersRepo from '../repos/users'
import {
  assertAdminCreateActor,
  assertEmailAvailable,
  assertMembershipTargets,
  resolvePlatformRole,
  sendWelcomeOrCompensate,
} from './admin-users-create'
import * as auditService from './audit'
import {
  createCredentialRow,
  issueWelcomeToken,
  newMemberId,
  newUserId,
  revokeWelcomeToken,
} from './user-shell'
import { sendWelcomeEmail } from './welcome-email'

type Db = DrizzleD1Database<typeof schema>

const CREATE_LIMIT = 20
const CREATE_WINDOW_MS = 60 * 60 * 1000
const RESEND_LIMIT = 10
const RESEND_WINDOW_MS = 60 * 60 * 1000

type MembershipInput = { orgId: string; role: string }

export type CreateAdminUserInput = {
  actorUserId: string
  actorPlatformRole: PlatformRole
  email: string
  name?: string
  platformRole?: PlatformRole | null
  memberships?: MembershipInput[]
  sendEmail?: boolean
  /** SPA origin for set-password link (e.g. http://localhost:5173). */
  webBaseUrl: string
  /** CORS/web origins — must not be derived from the token URL. */
  allowedOrigins: readonly string[]
  emailPort: EmailPort
  /** Optional path after set-password (safe relative only). */
  afterSetPasswordPath?: string
  requestId?: string
}
/**
 * Create BA user (no clear password), optional platform role + memberships, welcome token + email.
 * Email is sent last; failure compensates by cascade-deleting the new user.
 */
export async function createAdminUser(db: Db, input: CreateAdminUserInput) {
  await assertRateLimit(
    db,
    `admin-user-create:${input.actorUserId}`,
    CREATE_LIMIT,
    CREATE_WINDOW_MS,
  )
  const email = await assertAdminCreateActor(input)
  await assertEmailAvailable(db, input, email)
  const platformRole = await resolvePlatformRole(input)
  const memberships = input.memberships ?? []
  await assertMembershipTargets(db, input, memberships)

  const userId = newUserId()
  const name = (input.name?.trim() || email.split('@')[0] || 'User').slice(0, 120)
  const now = await createCredentialRow(db, { userId, email, name })

  if (platformRole) {
    await platformRolesRepo.setPlatformRole(db, userId, platformRole, now.getTime())
  }

  const createdMemberships: { organizationId: string; role: string }[] = []
  for (const m of memberships) {
    await orgsRepo.insertMember(db, {
      id: newMemberId(),
      organizationId: m.orgId,
      userId,
      role: m.role,
      createdAt: now,
    })
    createdMemberships.push({ organizationId: m.orgId, role: m.role })
  }

  const token = await issueWelcomeToken(db, userId, now)

  const welcomeEmailSent = await sendWelcomeOrCompensate(db, input, {
    userId,
    email,
    name,
    token,
  })

  await auditService.emitAdminUserProvisioned(db, {
    actorUserId: input.actorUserId,
    userId,
    email,
    platformRole,
    memberships: createdMemberships,
    requestId: input.requestId,
  })

  return {
    user: {
      id: userId,
      email,
      name,
      platformRole,
    },
    memberships: createdMemberships,
    welcomeEmailSent,
    _welcomeToken: token,
  }
}

export { listAdminUsers } from './admin-users-list'

export async function resendWelcome(
  db: Db,
  input: {
    actorUserId: string
    actorPlatformRole: PlatformRole
    userId: string
    webBaseUrl: string
    allowedOrigins: readonly string[]
    emailPort: EmailPort
  },
) {
  await assertRateLimit(
    db,
    `admin-user-resend:${input.actorUserId}`,
    RESEND_LIMIT,
    RESEND_WINDOW_MS,
  )

  if (input.actorPlatformRole !== 'super_admin' && input.actorPlatformRole !== 'staff') {
    throw AppError.forbidden('Platform role required')
  }

  const user = await usersRepo.findBaUserById(db, input.userId)
  if (!user?.email) throw AppError.notFound('User not found')

  if (input.actorPlatformRole === 'staff') {
    const actorOrgs = await orgsRepo.listMembershipsForUser(db, input.actorUserId)
    const targetOrgs = await orgsRepo.listMembershipsForUser(db, input.userId)
    const actorSet = new Set(actorOrgs.map((m) => m.organizationId))
    const shared = targetOrgs.some((m) => actorSet.has(m.organizationId))
    if (!shared) throw AppError.notFound('User not found')
  }

  await usersRepo.deleteVerificationsForUser(db, input.userId)
  const token = await issueWelcomeToken(db, input.userId, new Date())
  try {
    await sendWelcomeEmail({
      port: input.emailPort,
      email: user.email,
      name: user.name,
      token,
      base: input.webBaseUrl,
      allowedOrigins: input.allowedOrigins,
    })
  } catch {
    await revokeWelcomeToken(db, input.userId, token)
    throw AppError.internal('Failed to send welcome email')
  }

  return { ok: true as const }
}
