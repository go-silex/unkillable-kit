import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { betterAuth } from 'better-auth/minimal'
import { testUtils } from 'better-auth/plugins'
import { drizzle } from 'drizzle-orm/d1'
import { BA_BASE_PATH } from '../better-auth-base-path'
import type { CreateBetterAuthOpts } from '../better-auth-factory'
import { betterAuthDrizzleSchema } from '../better-auth-schema'
import { sessionCookieName } from '../cookie-name'
import { createKitOrganizationPlugin } from '../org-plugin'
import { createSessionGeneration } from '../policy/session-generation'

type TestSessionOptions = Pick<
  CreateBetterAuthOpts,
  'database' | 'secret' | 'baseURL' | 'cookieName' | 'useSecureCookies' | 'schema'
>

type TestSession = { userId: string; activeOrganizationId?: string }

/** Persist a session for a seeded User in a disposable test DB and return its Cookie header. */
export async function createTestSessionCookie(
  options: TestSessionOptions,
  { userId, activeOrganizationId }: TestSession,
): Promise<string> {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('createTestSessionCookie is only available in NODE_ENV=test')
  }
  const schema = options.schema ?? betterAuthDrizzleSchema
  const db = drizzle(options.database as never, { schema })
  const generation = createSessionGeneration(db, schema, false)
  const secure = options.useSecureCookies ?? true
  const name = `${secure ? '__Host-' : ''}${sessionCookieName({ name: options.cookieName })}`
  // Use a dedicated test issuer, never add the test plugin to the Kit runtime factory.
  const issuer = betterAuth({
    baseURL: options.baseURL,
    basePath: BA_BASE_PATH,
    secret: options.secret,
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    databaseHooks: { session: { create: { before: generation.stamp } } },
    session: {
      additionalFields: {
        credentialGeneration: { type: 'number', required: false, input: false, returned: false },
      },
    },
    advanced: {
      useSecureCookies: false,
      cookies: { session_token: { name, attributes: { secure } } },
    },
    plugins: [createKitOrganizationPlugin(), testUtils()],
  })
  const { test } = await issuer.$context
  const headers = await test.getAuthHeaders({
    userId,
    session: activeOrganizationId === undefined ? undefined : { activeOrganizationId },
  })
  const cookie = headers.get('cookie')
  if (!cookie) throw new Error('Better Auth did not return a test session cookie')
  return cookie
}
