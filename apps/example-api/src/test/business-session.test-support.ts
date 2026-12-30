import { betterAuthBaseURL, betterAuthOptionsFromEnv } from '@kit/auth'
import { baUser } from '@kit/auth/schema'
import { createTestSessionCookie } from '@kit/auth/testing'
import { createDb } from '@kit/db'
import { eq } from 'drizzle-orm'
import { schema } from '../db/schema'
import type { KitDb } from '../lib/db-type'
import { type ApiEnv, TEST_ORIGIN } from './api-fixture'

/**
 * A verified User with no credential, for scenarios that need a few rows instead of the demo seed
 * (on native D1 the seed costs one round trip per statement).
 */
export async function insertSessionUser(db: KitDb, id: string, email: string) {
  const now = new Date()
  await db
    .insert(baUser)
    .values({ id, name: id, email, emailVerified: true, createdAt: now, updatedAt: now })
}

/** Issue a real signed session for an existing user without exercising sign-in. */
export async function businessSessionCookie(env: ApiEnv, email: string): Promise<string> {
  const db = createDb(env.DB as unknown as D1Database, schema)
  const [user] = await db
    .select({ id: baUser.id })
    .from(baUser)
    .where(eq(baUser.email, email))
    .limit(1)
  if (!user) throw new Error(`No User found for ${email}`)
  const baseURL = betterAuthBaseURL(env, TEST_ORIGIN)
  return createTestSessionCookie(
    { database: env.DB, ...betterAuthOptionsFromEnv(env, baseURL) },
    { userId: user.id },
  )
}
