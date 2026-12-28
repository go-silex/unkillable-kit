import { describe, expect, it } from 'vitest'
import { runApproveStep } from './approve-step'
import { INVOKE_ONLY_PLAN_YAML } from './fixtures'
import { runInferStep } from './infer-step'
import { runInvokeStep } from './invoke-step'
import { loadRun } from './persist'
import type { DriveStep } from './step-io'
import { createMemoryDb } from './test/memory-db'
import { seedRun, stepIo } from './test/seed-run'

const ORG = 'org_a'
const RUN = 'run_lost'
const immediate: DriveStep = async (_name, fn) => fn()

function seed(db: D1Database, status: string, tasks?: Record<string, Record<string, unknown>>) {
  return seedRun(db, { runId: RUN, planYaml: INVOKE_ONLY_PLAN_YAML, status, tasks })
}

const started = { echo_hello: { outcome: 'started' } }

describe('receipt lost re-entry', () => {
  it('does not call invoke when the receipt is already started', async () => {
    const db = createMemoryDb()
    const view = await seed(db, 'running', started)
    let calls = 0
    await runInvokeStep({
      step: immediate,
      invoke: async () => {
        calls += 1
        return { output: 'again' }
      },
      view,
      taskId: 'echo_hello',
      tool: 'echo',
      io: stepIo(db, RUN, ['echo_hello']),
    })
    expect(calls).toBe(0)
    const row = await loadRun(db, RUN, ORG)
    const tasks = JSON.parse(row?.receipt_json ?? '{}').tasks
    expect(tasks.echo_hello).toMatchObject({ outcome: 'fail', errorCode: 'RECEIPT_LOST' })
  })

  it('writes started before the invoke port on first entry', async () => {
    const db = createMemoryDb()
    const view = await seed(db, 'running')
    let sawStarted = false
    await runInvokeStep({
      step: immediate,
      invoke: async () => {
        const row = await loadRun(db, RUN, ORG)
        sawStarted = JSON.parse(row?.receipt_json ?? '{}').tasks.echo_hello?.outcome === 'started'
        return { output: 'once' }
      },
      view,
      taskId: 'echo_hello',
      tool: 'echo',
      io: stepIo(db, RUN, ['echo_hello']),
    })
    expect(sawStarted).toBe(true)
    const row = await loadRun(db, RUN, ORG)
    expect(JSON.parse(row?.receipt_json ?? '{}').tasks.echo_hello.outcome).toBe('ok')
  })

  it('does not call infer when the receipt is already started', async () => {
    const db = createMemoryDb()
    const view = await seed(db, 'running', started)
    let calls = 0
    await runInferStep({
      step: immediate,
      infer: async () => {
        calls += 1
        return { text: 'n', tokens: 1 }
      },
      view,
      taskId: 'echo_hello',
      body: { prompt: 'x' },
      io: stepIo(db, RUN, ['echo_hello']),
    })
    expect(calls).toBe(0)
    const tasks = JSON.parse((await loadRun(db, RUN, ORG))?.receipt_json ?? '{}').tasks
    expect(tasks.echo_hello).toMatchObject({ outcome: 'fail', errorCode: 'RECEIPT_LOST' })
  })

  it('scrubs started to RECEIPT_LOST without a port call when the run is already terminal', async () => {
    const db = createMemoryDb()
    const view = await seed(db, 'failed', started)
    let calls = 0
    await expect(
      runInvokeStep({
        step: immediate,
        invoke: async () => {
          calls += 1
          return { output: 'no' }
        },
        view,
        taskId: 'echo_hello',
        tool: 'echo',
        io: stepIo(db, RUN, ['echo_hello']),
      }),
    ).rejects.toMatchObject({ name: 'DriveNonRetryableError', message: 'RECEIPT_LOST' })
    expect(calls).toBe(0)
    const row = await loadRun(db, RUN, ORG)
    expect(row?.status).toBe('failed')
    const tasks = JSON.parse(row?.receipt_json ?? '{}').tasks
    expect(tasks.echo_hello).toMatchObject({ outcome: 'fail', errorCode: 'RECEIPT_LOST' })
  })

  it('does not call the approval wait when open re-enters on started', async () => {
    const db = createMemoryDb()
    await seedRun(db, {
      runId: 'run_gate',
      planYaml: `flows: v0
plan:
  id: approve-lost
permits:
  tools: []
tasks:
  gate:
    approve:
      timeout_hours: 1
`,
      status: 'running',
      tasks: { gate: { outcome: 'started' } },
      canWrite: true,
    })
    let waits = 0
    await runApproveStep({
      step: immediate,
      awaitApproval: async () => {
        waits += 1
        return 'event'
      },
      taskId: 'gate',
      timeoutHours: 1,
      io: stepIo(db, 'run_gate', ['gate']),
    })
    expect(waits).toBe(0)
    const tasks = JSON.parse((await loadRun(db, 'run_gate', ORG))?.receipt_json ?? '{}').tasks
    expect(tasks.gate).toMatchObject({ outcome: 'fail', errorCode: 'RECEIPT_LOST' })
  })
})
