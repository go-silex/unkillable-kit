import { describe, expect, it } from 'vitest'
import { type DriveStep, driveFlowRun } from './drive'
import { INVOKE_ONLY_PLAN_YAML } from './fixtures'
import { loadRun as persistLoadRun } from './persist'
import { createMemoryDb } from './test/memory-db'
import { seedRun } from './test/seed-run'

const INFER_ONLY_PLAN_YAML = `flows: v0
plan:
  id: cancel-infer
  model: kit-infer
  max_tokens: 100
permits:
  tools:
    - echo
tasks:
  think:
    infer:
      prompt: "cancel-check"
      max_tokens: 40
`

const APPROVE_THEN_ECHO_YAML = `flows: v0
plan:
  id: cancel-approve
permits:
  tools:
    - echo
tasks:
  gate:
    approve: {}
  echo_hello:
    after:
      - gate
    invoke:
      tool: echo
      args:
        text: after-approve
`

function cancelBefore(db: D1Database, runId: string, prefix: string): DriveStep {
  return async (name, fn) => {
    if (name.startsWith(prefix)) {
      await db.prepare(`UPDATE flow_runs SET status = 'cancelled' WHERE id = ?`).bind(runId).run()
    }
    return fn()
  }
}

describe('drive cancel re-check', () => {
  it('does not call invoke when status is cancelled before the port', async () => {
    const orgId = 'org_a'
    const runId = 'run_cancel_invoke'
    const db = createMemoryDb()
    await seedRun(db, {
      runId,
      orgId,
      planYaml: INVOKE_ONLY_PLAN_YAML,
      status: 'queued',
      canWrite: true,
    })

    let invokes = 0
    await expect(
      driveFlowRun({
        step: cancelBefore(db, runId, 'invoke:'),
        db,
        invoke: async () => {
          invokes += 1
          return { output: 'late' }
        },
        payload: { runId, orgId },
        instanceId: runId,
      }),
    ).rejects.toMatchObject({ name: 'DriveNonRetryableError', message: 'cancelled' })
    expect(invokes).toBe(0)
    const row = await persistLoadRun(db, runId, orgId)
    expect(row?.status).toBe('cancelled')
  })

  it('does not call infer when status is cancelled before the port', async () => {
    const orgId = 'org_a'
    const runId = 'run_cancel_infer'
    const db = createMemoryDb()
    await seedRun(db, {
      runId,
      orgId,
      planYaml: INFER_ONLY_PLAN_YAML,
      status: 'queued',
      canWrite: true,
    })

    let infers = 0
    await expect(
      driveFlowRun({
        step: cancelBefore(db, runId, 'infer:'),
        db,
        invoke: async () => ({ output: 'unused' }),
        infer: async () => {
          infers += 1
          return { text: 'late', tokens: 1 }
        },
        payload: { runId, orgId },
        instanceId: runId,
      }),
    ).rejects.toMatchObject({ name: 'DriveNonRetryableError', message: 'cancelled' })
    expect(infers).toBe(0)
    const row = await persistLoadRun(db, runId, orgId)
    expect(row?.status).toBe('cancelled')
  })

  it('does not call awaitApproval when status is cancelled before the wait', async () => {
    const orgId = 'org_a'
    const runId = 'run_cancel_approve'
    const db = createMemoryDb()
    await seedRun(db, {
      runId,
      orgId,
      planYaml: APPROVE_THEN_ECHO_YAML,
      status: 'queued',
      canWrite: true,
    })

    let awaits = 0
    let invokes = 0
    await expect(
      driveFlowRun({
        step: cancelBefore(db, runId, 'approve:clock:gate:0'),
        db,
        invoke: async () => {
          invokes += 1
          return { output: 'late' }
        },
        awaitApproval: async () => {
          awaits += 1
          return 'timeout'
        },
        payload: { runId, orgId },
        instanceId: runId,
      }),
    ).rejects.toMatchObject({ name: 'DriveNonRetryableError', message: 'cancelled' })
    expect(awaits).toBe(0)
    expect(invokes).toBe(0)
    const row = await persistLoadRun(db, runId, orgId)
    expect(row?.status).toBe('cancelled')
  })
})
