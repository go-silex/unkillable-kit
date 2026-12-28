import * as flowsRepo from '@kit/flows/repos'
import { INVOKE_ONLY_PLAN_YAML } from '@kit/flows/run'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mintApiKey } from './services/auth'
import { bearerHeaders, sessionHeaders } from './test/api-fixture'
import {
  BOTH_ORGS,
  enableFlowsForOrgs,
  expectError,
  flowSessionCookie,
  MEMBER_EMAIL,
  ORG_ACME,
  STAFF_EMAIL,
  seedFlowsApp,
} from './test/flows-fixture.test-support'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('publish and check rejections', () => {
  const routes = ['/api/flows/plans', '/api/flows/plans/check']
  const payloads = [
    { name: 'extra grant key', body: { yaml: INVOKE_ONLY_PLAN_YAML, grant: {} } },
    { name: 'allowedTools', body: { yaml: INVOKE_ONLY_PLAN_YAML, allowedTools: ['net'] } },
    { name: 'empty yaml', body: { yaml: '' } },
  ]
  for (const route of routes) {
    for (const payload of payloads) {
      it(`POST ${route} with ${payload.name} is 400 VALIDATION_ERROR`, async () => {
        const { app, env, db } = await seedFlowsApp()
        await enableFlowsForOrgs(db, BOTH_ORGS)
        const cookie = await flowSessionCookie(env, STAFF_EMAIL)
        const res = await app.request(
          route,
          {
            method: 'POST',
            headers: sessionHeaders(cookie, ORG_ACME),
            body: JSON.stringify(payload.body),
          },
          env,
        )
        await expectError(res, 400, 'VALIDATION_ERROR')
      })
    }

    it(`POST ${route} with net tool is 400 checkPlan issues`, async () => {
      const { app, env, db } = await seedFlowsApp()
      await enableFlowsForOrgs(db, BOTH_ORGS)
      const cookie = await flowSessionCookie(env, STAFF_EMAIL)
      const yaml = `flows: v0
plan:
  id: net-only
permits:
  tools:
    - net
tasks:
  call_net:
    invoke:
      tool: net
`
      const res = await app.request(
        route,
        {
          method: 'POST',
          headers: sessionHeaders(cookie, ORG_ACME),
          body: JSON.stringify({ yaml }),
        },
        env,
      )
      expect(res.status).toBe(400)
      const body = (await res.json()) as {
        error: { code: string; details?: { issues?: unknown[] } }
      }
      expect(body.error.code).toBe('VALIDATION_ERROR')
      expect(Array.isArray(body.error.details?.issues)).toBe(true)
      expect(body.error.details?.issues?.length).toBeGreaterThan(0)
    })

    it(`POST ${route} is 403 for org-bound sk_ Bearer`, async () => {
      const { app, env, db } = await seedFlowsApp()
      await enableFlowsForOrgs(db, BOTH_ORGS)
      const minted = await mintApiKey(db, 'user_staff', {
        organizationId: ORG_ACME,
        name: 'flows-sk',
        scopes: ['read', 'write', 'admin'],
      })
      const res = await app.request(
        route,
        {
          method: 'POST',
          headers: bearerHeaders(minted.key),
          body: JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML }),
        },
        env,
      )
      await expectError(res, 403, 'FORBIDDEN')
    })

    it(`POST ${route} is 403 for seed member on org_acme`, async () => {
      const { app, env, db } = await seedFlowsApp()
      await enableFlowsForOrgs(db, BOTH_ORGS)
      const cookie = await flowSessionCookie(env, MEMBER_EMAIL)
      const res = await app.request(
        route,
        {
          method: 'POST',
          headers: sessionHeaders(cookie, ORG_ACME),
          body: JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML }),
        },
        env,
      )
      await expectError(res, 403, 'FORBIDDEN')
    })
  }
})

describe('V2 publish + enable', () => {
  it('POST /api/flows/plans with plan_key unique_plan and a non-unique D1 error is 500', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const cookie = await flowSessionCookie(env, STAFF_EMAIL)
    vi.spyOn(flowsRepo, 'insertPlanVersionIfNewBytes').mockRejectedValue(
      Object.assign(new Error('Failed query: insert into flow_plans\nparams: unique_plan'), {
        params: ['unique_plan'],
        cause: new Error(
          'D1_ERROR: NOT NULL constraint failed: flow_plans.unique_key: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)',
          { cause: new Error('NOT NULL constraint failed: flow_plans.unique_key') },
        ),
      }),
    )
    const res = await app.request(
      '/api/flows/plans',
      {
        method: 'POST',
        headers: sessionHeaders(cookie, ORG_ACME),
        body: JSON.stringify({
          yaml: INVOKE_ONLY_PLAN_YAML.replace('id: echo-only', 'id: unique_plan'),
        }),
      },
      env,
    )
    await expectError(res, 500, 'INTERNAL_ERROR')
  })

  it('PATCH /api/flows/plans/:planId enabled false then GET shows enabled false', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const cookie = await flowSessionCookie(env, STAFF_EMAIL)
    const headers = sessionHeaders(cookie, ORG_ACME)
    const created = await app.request(
      '/api/flows/plans',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML }),
      },
      env,
    )
    expect(created.status).toBe(201)
    const { plan } = (await created.json()) as { plan: { id: string } }
    const patch = await app.request(
      `/api/flows/plans/${plan.id}`,
      { method: 'PATCH', headers, body: JSON.stringify({ enabled: false }) },
      env,
    )
    expect(patch.ok).toBe(true)
    const get = await app.request(`/api/flows/plans/${plan.id}`, { headers }, env)
    expect(get.status).toBe(200)
    const got = (await get.json()) as { plan: { enabled: boolean } }
    expect(got.plan.enabled).toBe(false)
  })

  // T13: in-flight queued-after-disable lives in flows-v3.test.ts (POST 202 then PATCH)
})

describe('V2 plan check', () => {
  it('POST /api/flows/plans/check with invoke-only yaml is 200 and does not insert', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const cookie = await flowSessionCookie(env, STAFF_EMAIL)
    const headers = sessionHeaders(cookie, ORG_ACME)
    const res = await app.request(
      '/api/flows/plans/check',
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML }),
      },
      env,
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; requestId: string }
    expect(body).toEqual({ ok: true, requestId: body.requestId })
    expect(body.requestId).toMatch(/^req_/)
    const list = await app.request('/api/flows/plans', { headers }, env)
    expect(list.status).toBe(200)
    const listed = (await list.json()) as { plans: unknown[] }
    expect(listed.plans).toEqual([])
  })

  it('POST /api/flows/plans/check after createPlan is 200 not 409', async () => {
    const { app, env, db } = await seedFlowsApp()
    await enableFlowsForOrgs(db, BOTH_ORGS)
    const cookie = await flowSessionCookie(env, STAFF_EMAIL)
    const headers = sessionHeaders(cookie, ORG_ACME)
    const body = JSON.stringify({ yaml: INVOKE_ONLY_PLAN_YAML })
    const created = await app.request('/api/flows/plans', { method: 'POST', headers, body }, env)
    expect(created.status).toBe(201)
    const res = await app.request('/api/flows/plans/check', { method: 'POST', headers, body }, env)
    expect(res.status).toBe(200)
    const checked = (await res.json()) as { ok: boolean }
    expect(checked.ok).toBe(true)
  })
})
