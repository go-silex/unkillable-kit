import * as orgRolesRepo from '@kit/auth/repos/org-roles'
import { baMember } from '@kit/auth/schema'
import { FLOWS_MODULE_ID } from '@kit/flows'
import { INVOKE_ONLY_PLAN_YAML } from '@kit/flows/run'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import type { KitDb } from './lib/db-type'
import type { FlowConsoleCapabilities } from './services/flows-capabilities'
import { sessionHeaders } from './test/api-fixture'
import {
  BOTH_ORGS,
  enableFlowsForOrgs,
  expectError,
  flowSessionCookie,
  MEMBER_EMAIL,
  ORG_ACME,
  ORG_TEAM,
  publishPlan,
  STAFF_EMAIL,
  SUPER_EMAIL,
  seedFlowsApp,
  seedOperatorWriteOnAcme,
  seedSuperOnAcme,
} from './test/flows-fixture.test-support'

const READONLY = { setPlanEnabled: false, createPlan: false, createRun: false }

async function seedAuditorRole(db: KitDb, roleId: string, organizationId: string) {
  await orgRolesRepo.insertRole(db, {
    id: roleId,
    organizationId,
    key: 'auditor',
    name: 'Auditor',
    isSystem: false,
    createdAt: Date.now(),
  })
  await orgRolesRepo.upsertGrant(db, {
    organizationId,
    roleId,
    moduleId: FLOWS_MODULE_ID,
    access: 'read',
  })
}

async function listCaps(
  app: Awaited<ReturnType<typeof seedFlowsApp>>['app'],
  env: Awaited<ReturnType<typeof seedFlowsApp>>['env'],
  cookie: string,
  orgId: string,
) {
  const res = await app.request('/api/flows/plans', { headers: sessionHeaders(cookie, orgId) }, env)
  if (res.status !== 200) return { status: res.status }
  const body = (await res.json()) as { allowedOperations: FlowConsoleCapabilities }
  return { status: res.status, allowedOperations: body.allowedOperations }
}

function patchEnabled(
  app: Awaited<ReturnType<typeof seedFlowsApp>>['app'],
  env: Awaited<ReturnType<typeof seedFlowsApp>>['env'],
  cookie: string,
  orgId: string,
  planId: string,
  enabled: boolean,
) {
  return app.request(
    `/api/flows/plans/${planId}`,
    {
      method: 'PATCH',
      headers: sessionHeaders(cookie, orgId),
      body: JSON.stringify({ enabled }),
    },
    env,
  )
}

describe('GET /api/flows/plans allowedOperations', () => {
  it('matches PATCH and POST-run for admin; operator, read role, and super_admin operator stay denied', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const staffCookie = await flowSessionCookie(env, STAFF_EMAIL)
    const headers = sessionHeaders(staffCookie, ORG_ACME)
    const planId = await publishPlan(app, env, headers, INVOKE_ONLY_PLAN_YAML)

    const admin = await listCaps(app, env, staffCookie, ORG_ACME)
    expect(admin.allowedOperations).toEqual({
      setPlanEnabled: true,
      createPlan: true,
      createRun: true,
    })
    expect(
      (
        await app.request(
          `/api/flows/plans/${planId}/runs`,
          { method: 'POST', headers: sessionHeaders(staffCookie, ORG_ACME), body: '{}' },
          env,
        )
      ).status,
    ).toBe(202)
    expect((await patchEnabled(app, env, staffCookie, ORG_ACME, planId, false)).status).toBe(200)

    await seedOperatorWriteOnAcme(db)
    const operatorCookie = await flowSessionCookie(env, MEMBER_EMAIL)
    expect((await listCaps(app, env, operatorCookie, ORG_ACME)).allowedOperations).toEqual(READONLY)
    await expectError(
      await patchEnabled(app, env, operatorCookie, ORG_ACME, planId, true),
      403,
      'FORBIDDEN',
    )

    await seedAuditorRole(db, 'role_auditor_team', ORG_TEAM)
    await db
      .update(baMember)
      .set({ role: 'auditor' })
      .where(eq(baMember.userId, 'user_team_reader'))
      .run()
    const readerCookie = await flowSessionCookie(env, 'team-reader@kit.local')
    const reader = await listCaps(app, env, readerCookie, ORG_TEAM)
    expect(reader.status).toBe(200)
    expect(reader.allowedOperations).toEqual(READONLY)

    await seedSuperOnAcme(db)
    const superCookie = await flowSessionCookie(env, SUPER_EMAIL)
    expect((await listCaps(app, env, superCookie, ORG_ACME)).allowedOperations).toEqual(READONLY)
    await expectError(
      await patchEnabled(app, env, superCookie, ORG_ACME, planId, true),
      403,
      'FORBIDDEN',
    )
    await expectError(
      await app.request(
        `/api/flows/plans/${planId}/runs`,
        { method: 'POST', headers: sessionHeaders(superCookie, ORG_ACME), body: '{}' },
        env,
      ),
      403,
      'FORBIDDEN',
    )
    await expectError(
      await app.request(
        '/api/flows/plans',
        {
          method: 'POST',
          headers: sessionHeaders(superCookie, ORG_ACME),
          body: JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML }),
        },
        env,
      ),
      403,
      'FORBIDDEN',
    )
  })

  it('super_admin with a flows read-only custom role gets no write operations', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const staffCookie = await flowSessionCookie(env, STAFF_EMAIL)
    const headers = sessionHeaders(staffCookie, ORG_ACME)
    const planId = await publishPlan(app, env, headers, INVOKE_ONLY_PLAN_YAML)
    await seedAuditorRole(db, 'role_auditor_acme', ORG_ACME)
    await seedSuperOnAcme(db, 'auditor')
    const superCookie = await flowSessionCookie(env, SUPER_EMAIL)
    expect((await listCaps(app, env, superCookie, ORG_ACME)).allowedOperations).toEqual(READONLY)
    await expectError(
      await patchEnabled(app, env, superCookie, ORG_ACME, planId, false),
      403,
      'FORBIDDEN',
    )
  })
})
