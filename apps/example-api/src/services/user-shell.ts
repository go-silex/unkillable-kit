/**
 * BA user shell helpers shared by admin provision and invite S3.
 */
import { normalizeEmail } from '@kit/auth'
import { resetPasswordIdentifier } from '@kit/auth/factory'
import { findLoginAddressHolder } from '@kit/auth/repos/login-addresses'
import { baVerification } from '@kit/auth/schema'
import { isUniqueConstraintError } from '@kit/db'
import { hashPassword } from 'better-auth/crypto'
import { and, eq } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import type { schema } from '../db/schema'
import * as usersRepo from '../repos/users'

type Db = DrizzleD1Database<typeof schema>

const WELCOME_TTL_SEC = 3600

export function newUserId(): string {
  return `user_${crypto.randomUUID().replace(/-/g, '')}`
}

export function newMemberId(): string {
  return `mem_${crypto.randomUUID().replace(/-/g, '')}`
}

/** BA generateId(24)-style token. */
function newWelcomeToken(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')
}

function randomUnusablePassword(): string {
  return `x${crypto.randomUUID()}${crypto.randomUUID()}`
}

export async function createCredentialRow(
  db: Db,
  input: { userId: string; email: string; name: string },
): Promise<Date> {
  const passwordHash = await hashPassword(randomUnusablePassword())
  const now = new Date()
  await usersRepo.insertBaUserWithCredential(db, {
    id: input.userId,
    email: input.email,
    name: input.name,
    passwordHash,
    now,
  })
  return now
}

export async function issueWelcomeToken(db: Db, userId: string, now: Date): Promise<string> {
  const token = newWelcomeToken()
  await usersRepo.insertResetPasswordToken(db, {
    userId,
    token,
    expiresAt: new Date(now.getTime() + WELCOME_TTL_SEC * 1000),
    now,
  })
  return token
}

export async function revokeWelcomeToken(db: Db, userId: string, token: string): Promise<void> {
  const identifier = await resetPasswordIdentifier(token)
  await db
    .delete(baVerification)
    .where(and(eq(baVerification.identifier, identifier), eq(baVerification.value, userId)))
}

/**
 * Shell provision for S3 invite (no platform role). Does not send email — caller sends.
 * A competing holder gets an ordinary invitation, never a welcome token or cleanup.
 * On email failure, caller must `deleteBaUserCascade` only for a shell it created.
 */
export async function provisionUserShell(
  db: Db,
  input: { email: string; name?: string },
): Promise<{ userId: string; welcomeToken: string } | null> {
  const email = normalizeEmail(input.email)
  const userId = newUserId()
  const name = (input.name?.trim() || email.split('@')[0] || 'User').slice(0, 120)
  let now: Date
  try {
    now = await createCredentialRow(db, { userId, email, name })
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error
    const holder = await findLoginAddressHolder(db, email)
    if (!holder || holder.userId === userId) throw error
    return null
  }
  const welcomeToken = await issueWelcomeToken(db, userId, now)
  return { userId, welcomeToken }
}
