import { betterAuthBaseURL, betterAuthOptionsFromEnv } from '@kit/auth'
import { baUser } from '@kit/auth/schema'
import { createTestSessionCookie } from '@kit/auth/testing'
import { createDb } from '@kit/db'
import { eq } from 'drizzle-orm'
import { schema } from '../db/schema'
import { type ApiEnv, TEST_ORIGIN } from './api-fixture'

/** Issue a real signed session for a seeded user without exercising sign-in. */
export async function businessSessionCookie(
  env: ApiEnv,
  email: string,
  activeOrganizationId?: string,
): Promise<string> {
  const db = createDb(env.DB as unknown as D1Database, schema)
  const [user] = await db
    .select({ id: baUser.id })
    .from(baUser)
    .where(eq(baUser.email, email))
    .limit(1)
  if (!user) throw new Error(`No seeded user found for ${email}`)
  const baseURL = betterAuthBaseURL(env, TEST_ORIGIN)
  return createTestSessionCookie(
    { database: env.DB, ...betterAuthOptionsFromEnv(env, baseURL) },
    { userId: user.id, activeOrganizationId },
  )
}
