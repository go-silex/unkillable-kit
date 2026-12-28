import { describe, expect, it } from 'vitest'
import { createToolRegistry } from '..'
import { DriveNonRetryableError, type DriveStep, driveFlowRun } from './drive'
import { INVOKE_ONLY_PLAN_YAML } from './fixtures'
import { loadRun, persistBundle } from './persist'
import { createMemoryDb } from './test/memory-db'
import { SEED_ORG as ORG, seedRun, taskReceipts } from './test/seed-run'

const INSTANCE = 'wfinst_retry_io'
const D1_PERSIST = 'D1_ERROR: persist down'
const D1_LOAD = 'D1_ERROR: load down'

/** Workers RPC form after step.do: name collapses, message is `Name: message`. */
function reconstruct(err: unknown): Error {
  if (!(err instanceof Error)) throw err
  const name = err instanceof DriveNonRetryableError ? 'NonRetryableError' : err.name
  return new Error(`${name}: ${err.message}`)
}

async function retry<T>(fn: () => Promise<T>, limit: number): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt === limit || err instanceof DriveNonRetryableError) throw err
    }
  }
}

/** Only an exhausted invoke crosses the simulated RPC boundary. */
function shellStep(failIo: { current: boolean }): DriveStep {
  return async (name, fn, config) => {
    const invoke = name.startsWith('invoke:') && !name.endsWith(':failed')
    failIo.current = invoke
    try {
      return await retry(fn, config?.retries?.limit ?? 0)
    } catch (err) {
      throw invoke ? reconstruct(err) : err
    }
  }
}

const registry = createToolRegistry('example-api-drive-v0', [
  { name: 'echo', grantClass: 'mintable', effect: 'read' },
])

async function queuedRead(runId: string) {
  const db = createMemoryDb()
  await seedRun(db, { runId, registry, planYaml: INVOKE_ONLY_PLAN_YAML, status: 'queued' })
  return db
}

describe('sealed-read invoke: persist failures survive step.do reconstruction', () => {
  it('still records INVOKE_FAILED when the reconstructed error is the port throw', async () => {
    const runId = 'run_retry_reconstructed_port'
    const db = await queuedRead(runId)
    let calls = 0
    await expect(
      driveFlowRun({
        step: shellStep({ current: false }),
        db,
        invoke: async () => {
          calls += 1
          throw new Error('always-down')
        },
        payload: { runId, orgId: ORG },
        instanceId: INSTANCE,
      }),
    ).rejects.toBeInstanceOf(DriveNonRetryableError)
    expect(calls).toBe(4)
    const result = await taskReceipts(db, runId)
    expect(result.status).toBe('failed')
    expect(result.tasks.echo_hello?.errorCode).toBe('INVOKE_FAILED')
    expect(JSON.stringify(result.tasks)).not.toContain('always-down')
  })

  it.each([
    ['commitStarted', 'started'],
    ['load', 'load'],
  ] as const)(
    'surfaces a plain D1 failure from %s before the port is called',
    async (_label, when) => {
      const runId = `run_retry_d1_before_${when}`
      const db = await queuedRead(runId)
      const failIo = { current: false }
      let calls = 0
      let failures = 0
      const thrown = when === 'load' ? D1_LOAD : D1_PERSIST
      await expect(
        driveFlowRun({
          step: shellStep(failIo),
          db,
          invoke: async () => {
            calls += 1
            return { output: 'should-not-run' }
          },
          persistBundle: async (database, input) => {
            if (failIo.current && when === 'started') {
              const task = JSON.parse(input.receiptJson).tasks?.echo_hello
              if (task?.outcome === 'started') {
                failures += 1
                throw new Error(D1_PERSIST)
              }
            }
            return persistBundle(database, input)
          },
          loadRun: async (database, id, orgId) => {
            if (failIo.current && when === 'load') {
              failures += 1
              throw new Error(D1_LOAD)
            }
            return loadRun(database, id, orgId)
          },
          payload: { runId, orgId: ORG },
          instanceId: INSTANCE,
        }),
      ).rejects.toMatchObject({ name: 'Error', message: `Error: ${thrown}` })
      expect(calls).toBe(0)
      expect(failures).toBe(4)
      const row = await loadRun(db, runId, ORG)
      expect(row?.receipt_json).not.toContain('INVOKE_FAILED')
    },
  )

  it('surfaces a plain D1 failure while committing a successful port result', async () => {
    const runId = 'run_retry_d1_ok_commit'
    const db = await queuedRead(runId)
    const failIo = { current: false }
    let calls = 0
    let failures = 0
    await expect(
      driveFlowRun({
        step: shellStep(failIo),
        db,
        invoke: async () => {
          calls += 1
          return { output: 'recovered-text' }
        },
        persistBundle: async (database, input) => {
          if (failIo.current) {
            const task = JSON.parse(input.receiptJson).tasks?.echo_hello
            if (task?.outcome === 'ok') {
              failures += 1
              throw new Error(D1_PERSIST)
            }
          }
          return persistBundle(database, input)
        },
        payload: { runId, orgId: ORG },
        instanceId: INSTANCE,
      }),
    ).rejects.toMatchObject({ name: 'Error', message: `Error: ${D1_PERSIST}` })
    expect(calls).toBe(4)
    expect(failures).toBe(4)
    const row = await loadRun(db, runId, ORG)
    expect(row?.receipt_json).not.toContain('INVOKE_FAILED')
    expect(row?.receipt_json).not.toContain('recovered-text')
  })

  it('surfaces a shell-reconstructed non-retryable step error instead of INVOKE_FAILED', async () => {
    const runId = 'run_retry_reconstructed_cancelled'
    const db = await queuedRead(runId)
    let calls = 0
    const step = shellStep({ current: false })
    const wrapped: DriveStep = async (name, fn, config) => {
      if (name.startsWith('invoke:') && !name.endsWith(':failed')) {
        await db.prepare(`UPDATE flow_runs SET status = 'cancelled' WHERE id = ?`).bind(runId).run()
      }
      return step(name, fn, config)
    }
    await expect(
      driveFlowRun({
        step: wrapped,
        db,
        invoke: async () => {
          calls += 1
          return { output: 'nope' }
        },
        payload: { runId, orgId: ORG },
        instanceId: INSTANCE,
      }),
    ).rejects.toMatchObject({ name: 'Error', message: 'NonRetryableError: cancelled' })
    expect(calls).toBe(0)
    const row = await loadRun(db, runId, ORG)
    expect(row?.receipt_json ?? '').not.toContain('INVOKE_FAILED')
  })
})
