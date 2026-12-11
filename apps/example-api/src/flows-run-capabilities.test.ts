import { baMember } from '@kit/auth/schema'
import { describe, expect, it } from 'vitest'
import { sessionHeaders } from './test/api-fixture'
import {
  approvalPlanYaml,
  flowSessionCookie,
  MEMBER_EMAIL,
  ORG_ACME,
  publishWaitingRun,
  SUPER_EMAIL,
  type seedFlowsApp,
  seedOperatorWriteOnAcme,
} from './test/flows-fixture.test-support'

const APPROVE_YAML = approvalPlanYaml('approve-caps', 'after')

const publishWaiting = () => publishWaitingRun(APPROVE_YAML)

async function getRunCaps(
  app: Awaited<ReturnType<typeof seedFlowsApp>>['app'],
  env: Awaited<ReturnType<typeof seedFlowsApp>>['env'],
  cookie: string,
  runId: string,
  orgId = ORG_ACME,
) {
  const res = await app.request(
    `/api/flows/runs/${runId}`,
    { headers: sessionHeaders(cookie, orgId) },
    env,
  )
  const body = (await res.json()) as {
    allowedOperations?: { decideApproval: boolean }
  }
  return { status: res.status, allowedOperations: body.allowedOperations }
}

describe('GET /api/flows/runs/:id allowedOperations.decideApproval', () => {
  it('is true for org admin and false for operator / super_admin-operator', async () => {
    const { app, env, db, cookie, runId } = await publishWaiting()

    expect((await getRunCaps(app, env, cookie, runId)).allowedOperations).toEqual({
      decideApproval: true,
    })

    await seedOperatorWriteOnAcme(db)
    const operatorCookie = await flowSessionCookie(env, MEMBER_EMAIL)
    expect((await getRunCaps(app, env, operatorCookie, runId)).allowedOperations).toEqual({
      decideApproval: false,
    })

    await db
      .insert(baMember)
      .values({
        id: 'mem_super_op_caps',
        organizationId: ORG_ACME,
        userId: 'user_super',
        role: 'operator',
        createdAt: new Date(),
      })
      .run()
    const superCookie = await flowSessionCookie(env, SUPER_EMAIL)
    expect((await getRunCaps(app, env, superCookie, runId)).allowedOperations).toEqual({
      decideApproval: false,
    })
  })
})
