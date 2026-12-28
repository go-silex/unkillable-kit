import { type CreateBetterAuthOpts, createBetterAuth } from '@kit/auth/factory'
import { createRequestAuthorization } from '@kit/auth/hono'
import { createTestSessionCookie } from '@kit/auth/testing'
import { AppError } from '@kit/core'
import type { KitD1Database } from '@kit/db'
import { kitSchemaFiles } from '@kit/db/kit-schema'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { Hono } from 'hono'
import { expect, it, onTestFinished, vi } from 'vitest'
import { migrateD1 } from '../test/local-d1'

const userId = 'fixture-user'
const organizationId = 'fixture-org'

function sqliteD1(): KitD1Database {
  return createMigratedSqliteD1(new Database(':memory:'), onTestFinished).d1
}

function guardedApp(options: CreateBetterAuthOpts) {
  const auth = createBetterAuth(options)
  const authorization = createRequestAuthorization({ db: () => options.database, auth: () => auth })
  const app = new Hono()
  app.onError((error) => {
    if (error instanceof AppError)
      return Response.json({ code: error.code }, { status: error.status })
    throw error
  })
  app.get('/orgs/:orgId', authorization.requireOrgContext(), (c) => {
    const { identity, organization } = authorization.view(c)
    return c.json({ identity, organization })
  })
  app.all('/api/auth/*', authorization.betterAuthMount, (c) => auth.handler(c.req.raw))
  return app
}

it.each([
  {
    backend: 'SQLite adapter',
    database: sqliteD1,
    baseURL: 'http://localhost:8787',
    secure: false,
  },
  {
    backend: 'local workerd D1',
    database: async (): Promise<KitD1Database> => {
      const { worker } = await migrateD1(kitSchemaFiles())
      return worker.getD1Database('DB')
    },
    baseURL: 'https://auth.example.test',
    secure: true,
  },
])(
  'admits a passwordless fixture on $backend and refuses it after revocation or disable',
  async ({ database, baseURL, secure }) => {
    const db = await database()
    const now = Date.now()
    await db.batch!([
      db
        .prepare(
          'INSERT INTO user (id, name, email, credential_generation, created_at, updated_at) VALUES (?, ?, ?, 7, ?, ?)',
        )
        .bind(userId, 'Test User', 'member@example.test', now, now),
      db
        .prepare('INSERT INTO organization (id, name, slug, created_at) VALUES (?, ?, ?, ?)')
        .bind(organizationId, 'Test Organization', 'fixture-org', now),
      db
        .prepare(
          "INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', ?)",
        )
        .bind('fixture-membership', organizationId, userId, now),
    ])
    const options = {
      database: db,
      baseURL,
      secret: `${crypto.randomUUID()}${crypto.randomUUID()}`,
      trustedOrigins: [baseURL],
      allowLoopbackOrigins: !secure,
      useSecureCookies: secure,
      ...(secure ? { cookieName: 'custom_session' } : {}),
    }
    const app = guardedApp(options)
    const route = `/orgs/${organizationId}`
    const get = (path: string, cookie: string) =>
      app.request(`${baseURL}${path}`, { headers: { cookie } })
    const mint = (activeOrganizationId?: string) =>
      createTestSessionCookie(options, { userId, activeOrganizationId })

    // Deliberately no credential account: both the Kit guard and Better Auth must accept the session.
    const cookie = await mint(organizationId)
    const admitted = await get(route, cookie)
    expect(admitted.status).toBe(200)
    const native = await get('/api/auth/get-session', cookie)
    expect(native.status).toBe(200)
    const details = (await native.json()) as { session: { id: string }; user: { id: string } }
    expect(details).toMatchObject({
      user: { id: userId },
      session: { activeOrganizationId: organizationId },
    })
    expect(await admitted.json()).toMatchObject({
      identity: { method: 'session', subject: userId, sessionId: details.session.id },
      organization: { id: organizationId, status: 'active', role: 'member' },
    })

    await db.prepare('DELETE FROM session WHERE id = ?').bind(details.session.id).run()
    expect((await get(route, cookie)).status).toBe(401)

    const nextCookie = await mint()
    expect((await get(route, nextCookie)).status).toBe(200)
    await db.prepare('UPDATE user SET disabled = 1 WHERE id = ?').bind(userId).run()
    expect((await get(route, nextCookie)).status).toBe(401)
    await expect(mint()).rejects.toThrow()
  },
)

it('refuses to create a fixture outside the test environment', async () => {
  const database = sqliteD1()
  vi.stubEnv('NODE_ENV', 'production')
  try {
    await expect(
      createTestSessionCookie(
        {
          database,
          baseURL: 'https://auth.example.test',
          secret: crypto.randomUUID(),
        },
        { userId },
      ),
    ).rejects.toThrow('only available in NODE_ENV=test')
  } finally {
    vi.unstubAllEnvs()
  }
})
