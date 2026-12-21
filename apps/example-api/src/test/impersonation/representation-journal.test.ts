import { createHostedDispatch } from '@kit/auth/hosted-dispatch'
import {
  confirmOrganizationRepresentation,
  setOrganizationRepresentationApp,
  startOrganizationRepresentation,
  stopOrganizationRepresentation,
} from '@kit/auth/repos/organization-representation'
import { baMember, baSession, baUser, organizationRepresentationJournal } from '@kit/auth/schema'
import { authorizeHostedPrincipal } from '@kit/auth/snapshot'
import { encodeListCursor } from '@kit/core'
import { countD1RoundTrips } from '@kit/db/testing'
import { and, eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { authorization } from '../../middleware/authorization'
import { TENANCY_PASSWORD } from '../../seed/tenancy-data'
import { mintApiKey } from '../../services/auth'
import type { AppEnv } from '../../types'
import { bearerHeaders, createSeededDemoApi, loginCookie, sessionHeaders } from '../api-fixture'

const path = '/api/me/representation-journal'
const selection = { organizationId: 'org_team', subjectUserId: 'user_team_reader', mode: 'read' }

describe('personal representation journal', () => {
  it('retains and isolates starts across Apps, return, sign-out, membership removal and disablement', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { environment: 'test', notes: false },
    })
    const actor = await loginCookie(app, env, 'team-owner@kit.local', TENANCY_PASSWORD)
    let subject = await loginCookie(app, env, 'team-reader@kit.local', TENANCY_PASSWORD)
    const request = (cookie: string, url: string, method = 'GET', body?: object, fence = 'none') =>
      app.request(
        url,
        {
          method,
          headers: { ...sessionHeaders(cookie), 'X-Impersonation-Id': fence },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        env,
      )
    await setOrganizationRepresentationApp(db, 'example-api', { enabled: true })
    const confirmation = await request(
      actor,
      '/api/organization-representation/confirm',
      'POST',
      selection,
    )
    expect(confirmation.status).toBe(200)
    const { confirmationId } = (await confirmation.json()) as { confirmationId: string }
    const started = await request(actor, '/api/organization-representation/start', 'POST', {
      ...selection,
      confirmationId,
    })
    expect(started.status).toBe(200)
    const { id } = (await started.json()) as { id: string }
    expect((await request(actor, path, 'GET', undefined, id)).status).toBe(403)
    await setOrganizationRepresentationApp(db, 'example-api', { enabled: false })
    expect((await request(actor, path, 'GET', undefined, id)).status).toBe(403)
    expect(
      (await request(actor, '/api/impersonation/stop', 'POST', { impersonationId: id }, id)).status,
    ).toBe(200)

    const [session] = await db
      .select()
      .from(baSession)
      .where(eq(baSession.userId, 'user_team_owner'))
    await setOrganizationRepresentationApp(db, 'other-example', { enabled: true })
    const binding = {
      appId: 'other-example',
      sessionId: session!.id,
      actorUserId: 'user_team_owner',
      subjectUserId: 'user_team_reader',
      organizationId: 'org_team',
    }
    const otherConfirmation = await confirmOrganizationRepresentation(db, binding)
    expect(otherConfirmation).toBeTruthy()
    const other = await startOrganizationRepresentation(db, {
      ...binding,
      confirmationId: otherConfirmation!,
    })
    expect(other).not.toBeNull()
    expect((await request(actor, path)).status).toBe(403)
    await setOrganizationRepresentationApp(db, 'other-example', { enabled: false })
    expect((await request(actor, path)).status).toBe(403)
    expect(
      await stopOrganizationRepresentation(db, {
        appId: binding.appId,
        sessionId: binding.sessionId,
        expectedId: other!.id,
      }),
    ).toBe(true)
    // Force a timestamp tie while retaining the two genuinely committed starts.
    await db
      .update(organizationRepresentationJournal)
      .set({ startedAt: 1700000000000, actorName: 'First actor' })
      .where(eq(organizationRepresentationJournal.delegationId, id))
    await db
      .update(organizationRepresentationJournal)
      .set({ startedAt: 1700000000000, actorName: 'Second actor' })
      .where(eq(organizationRepresentationJournal.delegationId, other!.id))

    expect((await request(subject, '/api/auth/sign-out', 'POST')).status).toBe(200)
    subject = await loginCookie(app, env, 'team-reader@kit.local', TENANCY_PASSWORD)
    await db
      .delete(baMember)
      .where(and(eq(baMember.userId, 'user_team_reader'), eq(baMember.organizationId, 'org_team')))
    await setOrganizationRepresentationApp(db, 'example-api', { enabled: false })
    const first = await request(subject, `${path}?limit=1`)
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toContain('no-store')
    const page = (await first.json()) as {
      items: Array<{ actorName: string; startedAt: number }>
      nextCursor: string | null
      requestId: string
    }
    expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor', 'requestId'])
    expect(page.items).toEqual([{ actorName: 'Second actor', startedAt: 1700000000000 }])
    expect(page.nextCursor).toBeTruthy()
    const decoded = JSON.parse(
      atob(page.nextCursor!.replace(/-/g, '+').replace(/_/g, '/')),
    ) as Record<string, unknown>
    expect(Object.values(decoded)).not.toContain(id)
    expect(Object.values(decoded)).not.toContain(other!.id)
    const second = await request(
      subject,
      `${path}?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`,
    )
    expect(second.status).toBe(200)
    expect(await second.json()).toMatchObject({
      items: [{ actorName: 'First actor', startedAt: 1700000000000 }],
      nextCursor: null,
    })
    for (const extra of [
      'subjectUserId=user_team_reader',
      'organizationId=org_team',
      'cursor=invalid',
      'cursor=',
      `cursor=${encodeListCursor({ createdAt: 1700000000000, id: '1.5' })}`,
      'limit=0',
      'limit=1&limit=2',
      'cursor=a&cursor=b',
    ]) {
      const refused = await request(subject, `${path}?${extra}`)
      expect(refused.status).toBe(400)
      expect(await refused.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    }
    for (const email of ['team-owner@kit.local', 'super@kit.local']) {
      const cookie = await loginCookie(app, env, email, TENANCY_PASSWORD)
      const own = await request(cookie, path)
      expect(own.status).toBe(200)
      expect(await own.json()).toMatchObject({ items: [], nextCursor: null })
      expect((await request(cookie, `${path}?subjectUserId=user_team_reader`)).status).toBe(400)
    }
  })

  it('refuses if a V1 delegation commits after authentication but before the journal read', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { environment: 'test', notes: false },
    })
    const actor = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const admin = await loginCookie(app, env, 'super@kit.local', TENANCY_PASSWORD)
    const request = (cookie: string, url: string, body: object) =>
      app.request(
        url,
        {
          method: 'POST',
          headers: { ...sessionHeaders(cookie, 'org_acme'), 'X-Impersonation-Id': 'none' },
          body: JSON.stringify(body),
        },
        env,
      )
    const permission = await app.request(
      '/api/admin/impersonation/permissions',
      {
        method: 'PATCH',
        headers: { ...sessionHeaders(admin, 'org_acme'), 'X-Impersonation-Id': 'none' },
        body: JSON.stringify({ role: 'staff', read: true, write: false }),
      },
      env,
    )
    expect(permission.status).toBe(200)
    await db.insert(organizationRepresentationJournal).values({
      delegationId: 'earlier-start',
      subjectUserId: 'user_staff',
      actorUserId: 'user_team_owner',
      actorName: 'Earlier actor',
      startedAt: 1700000000000,
    })
    const baseline = await app.request(
      path,
      {
        headers: { ...sessionHeaders(actor), 'X-Impersonation-Id': 'none' },
      },
      env,
    )
    expect(baseline.status).toBe(200)
    expect(await baseline.json()).toMatchObject({
      items: [{ actorName: 'Earlier actor', startedAt: 1700000000000 }],
    })
    let committed = false
    const binding = env.DB
    const intercepted = {
      ...binding,
      async batch(statements: unknown[]) {
        const snapshot = await binding.batch(statements)
        if (!committed) {
          committed = true
          const start = await request(actor, '/api/impersonation/start', {
            organizationId: 'org_acme',
            subjectUserId: 'user_team_owner',
            mode: 'read',
          })
          expect(start.status).toBe(200)
        }
        return snapshot
      },
    }
    const measured = countD1RoundTrips(intercepted)
    const response = await app.request(
      path,
      {
        headers: { ...sessionHeaders(actor), 'X-Impersonation-Id': 'none' },
      },
      { ...env, DB: measured.db },
    )
    expect(committed).toBe(true)
    expect(response.status).toBe(403)
    expect(JSON.stringify(await response.json())).not.toContain('Earlier actor')
    expect(measured.count).toBe(2)
  })

  it('refuses a branded hosted OAuth/MCP dispatch on the real app', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { environment: 'test', notes: false },
    })
    const [reader] = await db
      .select({ generation: baUser.credentialGeneration })
      .from(baUser)
      .where(eq(baUser.id, 'user_team_reader'))
    const admission = await authorizeHostedPrincipal({
      db: env.DB,
      principal: {
        userId: 'user_team_reader',
        grantId: 'fixture-grant',
        clientId: 'fixture-client',
        credentialGeneration: reader!.generation,
      },
    })
    expect(admission.status).toBe('allowed')
    if (admission.status !== 'allowed') throw new Error('Hosted fixture admission failed')
    const dispatch = createHostedDispatch({
      app,
      env: env as unknown as AppEnv['Bindings'],
      authorization,
      admission,
      outer: new Request('https://api.example.test/mcp'),
    })
    try {
      expect((await dispatch.fetch({ method: 'GET', path })).status).toBe(403)
    } finally {
      dispatch.close()
    }
  })

  it('refuses API keys, bearer channels, and V1 delegation', async () => {
    const { app, env, db } = await createSeededDemoApi({
      seed: { environment: 'test', notes: false },
    })
    const actor = await loginCookie(app, env, 'staff@kit.local', TENANCY_PASSWORD)
    const admin = await loginCookie(app, env, 'super@kit.local', TENANCY_PASSWORD)
    const req = (cookie: string, url: string, method = 'GET', body?: object, fence = 'none') =>
      app.request(
        url,
        {
          method,
          headers: { ...sessionHeaders(cookie, 'org_acme'), 'X-Impersonation-Id': fence },
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        env,
      )
    const { key } = await mintApiKey(db, 'user_staff', {
      organizationId: 'org_acme',
      scopes: ['read'],
    })
    expect((await app.request(path, { headers: bearerHeaders(key, 'org_acme') }, env)).status).toBe(
      403,
    )
    expect(
      (
        await app.request(
          path,
          { headers: { ...sessionHeaders(actor), authorization: `Bearer ${key}` } },
          env,
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await app.request(
          path,
          { headers: { ...sessionHeaders(actor), authorization: 'Bearer oauth-token' } },
          env,
        )
      ).status,
    ).toBe(401)
    expect(
      (
        await req(admin, '/api/admin/impersonation/permissions', 'PATCH', {
          role: 'staff',
          read: true,
          write: true,
        })
      ).status,
    ).toBe(200)
    const start = await req(actor, '/api/impersonation/start', 'POST', {
      organizationId: 'org_acme',
      subjectUserId: 'user_team_owner',
      mode: 'read',
    })
    expect(start.status).toBe(200)
    const { impersonation } = (await start.json()) as { impersonation: { id: string } }
    expect((await req(actor, path, 'GET', undefined, impersonation.id)).status).toBe(403)
  })
})
