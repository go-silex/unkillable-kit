import { DriveNonRetryableError, type DriveStep } from '../drive'
import type { FlowRunRow } from '../persist'
import { createMemoryDb } from './memory-db'
import { seedRun } from './seed-run'

export const ORG = 'org_notice'
export const RUN = 'run_notice'
export const HOUR = 3_600_000
export const T0 = Date.UTC(2026, 8, 28, 8)

const PLAN = `flows: v0
plan:
  id: approval-notice
permits:
  tools:
    - echo
tasks:
  gate:
    approve:
      timeout_hours: 1
  echo_hello:
    after:
      - gate
    invoke:
      tool: echo
`

export async function seed(yaml = PLAN, status: 'queued' | 'running' = 'queued') {
  const db = createMemoryDb()
  await seedRun(db, { runId: RUN, planYaml: yaml, status, orgId: ORG, canWrite: true })
  return db
}

export async function decide(db: D1Database, taskId: string, decision: 'approved' | 'rejected') {
  await db
    .prepare(
      `INSERT INTO flow_run_approvals (id, org_id, run_id, task_id, decision, decided_by, decided_at)
     VALUES (?, ?, ?, ?, ?, 'user_staff', ?)`,
    )
    .bind(`approval_${taskId}`, ORG, RUN, taskId, decision, Date.now())
    .run()
}

export async function state(db: D1Database) {
  const row = await db
    .prepare('SELECT status, error_code, receipt_json FROM flow_runs WHERE org_id = ? AND id = ?')
    .bind(ORG, RUN)
    .first<Pick<FlowRunRow, 'status' | 'error_code' | 'receipt_json'>>()
  if (!row) throw new Error('missing run')
  const receipt: { tasks?: Record<string, { outcome: string; errorCode?: string }> } = JSON.parse(
    row.receipt_json ?? '{}',
  )
  return { ...row, tasks: receipt.tasks ?? {} }
}

export async function decision(db: D1Database, taskId = 'gate') {
  return db
    .prepare(
      'SELECT decision FROM flow_run_approvals WHERE org_id = ? AND run_id = ? AND task_id = ?',
    )
    .bind(ORG, RUN, taskId)
    .first<{ decision: string }>()
}

/** Executes callbacks like the Workflow owner, including retries and optional replay. */
export function ownerStep(
  options: {
    cache?: Map<string, unknown>
    names?: string[]
    errors?: unknown[]
    before?: (name: string) => Promise<void>
  } = {},
): DriveStep {
  return async (name, fn, config) => {
    options.names?.push(name)
    if (options.cache?.has(name)) return options.cache.get(name) as never
    await options.before?.(name)
    const limit = config?.retries?.limit ?? 0
    for (let attempt = 0; ; attempt++) {
      try {
        const value = await fn()
        options.cache?.set(name, value)
        return value
      } catch (error) {
        options.errors?.push(error)
        if (error instanceof DriveNonRetryableError || attempt >= limit) throw error
      }
    }
  }
}
