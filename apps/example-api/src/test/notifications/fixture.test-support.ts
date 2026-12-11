import { kitNotifications } from '@kit/notifications/schema'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { expect } from 'vitest'
import type { schema } from '../../db/schema'
import { seedTenancyDemo } from '../../seed/seed-tenancy'
import { TENANCY_PERSONAS } from '../../seed/tenancy-data'
import {
  type ApiApp,
  type ApiEnv,
  bearerHeaders,
  createApiTestContext,
  sessionHeaders,
} from '../api-fixture'
import { businessSessionCookie } from '../business-session.test-support'
import { hashFixtureCredential } from '../fixture-credential'

export type NotificationFixture = {
  app: ApiApp
  env: ApiEnv
  db: DrizzleD1Database<typeof schema>
  headersFor(userId: string, orgId?: string): Promise<Record<string, string>>
  bearerFor(userId: string, orgId: string): Promise<Record<string, string>>
}

/** Real migrations, seeded tenancy and lazily created session credentials. */
export async function createNotificationFixture(): Promise<NotificationFixture> {
  const { app, env, db } = createApiTestContext()
  await seedTenancyDemo(db, { environment: 'test', force: true }, hashFixtureCredential)
  const cookies = new Map<string, Promise<string>>()

  async function headersFor(userId: string, orgId?: string): Promise<Record<string, string>> {
    const persona = TENANCY_PERSONAS.find((entry) => entry.id === userId)
    if (!persona) throw new Error(`Unknown tenancy persona: ${userId}`)
    let cookie = cookies.get(userId)
    if (!cookie) {
      cookie = businessSessionCookie(env, persona.email)
      cookies.set(userId, cookie)
    }
    return sessionHeaders(await cookie, orgId)
  }

  async function bearerFor(userId: string, orgId: string): Promise<Record<string, string>> {
    const response = await app.request(
      '/api/keys',
      {
        method: 'POST',
        headers: await headersFor(userId, orgId),
        body: JSON.stringify({ organizationId: orgId, scopes: ['read', 'write', 'admin'] }),
      },
      env,
    )
    if (response.status !== 200) throw new Error(`API key mint failed: ${response.status}`)
    const { key } = (await response.json()) as { key: string }
    return bearerHeaders(key, orgId)
  }

  return { app, env, db, headersFor, bearerFor }
}

export const inboxBase = '/api/orgs/org_acme/notifications'

export type InboxPage = {
  items: Array<{
    id: string
    type: string
    source: { kind: string; id: string }
    content: { title: string; body: string; href: string }
    readAt: number | null
    resolvedAt: number | null
  }>
  nextCursor: string | null
  requestId: string
}

export type InboxFixture = NotificationFixture & {
  insert(id: string, overrides?: Partial<typeof kitNotifications.$inferInsert>): Promise<void>
  request(path: string, init?: RequestInit): Promise<Response>
  page(path?: string): Promise<InboxPage>
  count(): Promise<number>
}

export async function createInboxFixture(): Promise<InboxFixture> {
  const fixture = await createNotificationFixture()
  async function insert(id: string, overrides: Partial<typeof kitNotifications.$inferInsert> = {}) {
    await fixture.db.insert(kitNotifications).values({
      id,
      orgId: 'org_acme',
      userId: 'user_staff',
      typeKey: 'tasks.assigned',
      sourceKind: 'task',
      sourceId: id,
      paramsJson: JSON.stringify({ taskTitle: 'Café 東京' }),
      moduleId: 'tasks',
      createdAt: 100,
      ...overrides,
    })
  }
  async function request(path: string, init: RequestInit = {}) {
    return fixture.app.request(
      path,
      {
        ...init,
        headers: { ...(await fixture.headersFor('user_staff', 'org_acme')), ...init.headers },
      },
      fixture.env,
    )
  }
  async function page(path = inboxBase): Promise<InboxPage> {
    const response = await request(path)
    expect(response.status).toBe(200)
    return response.json() as Promise<InboxPage>
  }
  async function count() {
    const response = await request(`${inboxBase}/unread-count`)
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ unreadCount: expect.any(Number) })
    if (
      !body ||
      typeof body !== 'object' ||
      !('unreadCount' in body) ||
      typeof body.unreadCount !== 'number'
    )
      throw new Error('Invalid unread count')
    return body.unreadCount
  }
  return { ...fixture, insert, request, page, count }
}
