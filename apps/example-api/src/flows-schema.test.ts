import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cloneSqliteTemplate, createMigratedSqliteTemplate } from '@kit/db/testing'
import type Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))

/** Migrated database holding plan `plan_a` in `org_a`. */
function openMigrated() {
  const { sqlite } = cloneSqliteTemplate(
    createMigratedSqliteTemplate(join(__dirname, '../migrations')),
  )
  const now = Date.now()
  sqlite
    .prepare(
      `INSERT INTO flow_plans (id, org_id, plan_key, version, enabled, plan_json, plan_digest, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, '{}', 'digest', ?, ?)`,
    )
    .run('plan_a', 'org_a', 'echo', now, now)
  return sqlite
}

/** Insert a run of `plan_a` under `orgId`. */
function insertRun(
  sqlite: Database.Database,
  id: string,
  orgId: string,
  status: 'queued' | 'running',
) {
  const now = Date.now()
  sqlite
    .prepare(
      `INSERT INTO flow_runs (
        id, org_id, plan_id, plan_key, status, actor_id, snapshot_json, plan_digest, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, orgId, 'plan_a', 'echo', status, 'user_1', '{}', 'digest', now, now)
}

describe('flow_plans / flow_runs schema (composite tenancy FK)', () => {
  it('rejects run whose org_id does not match plan org_id', () => {
    const sqlite = openMigrated()

    expect(() => insertRun(sqlite, 'run_x', 'org_b', 'queued')).toThrow(/FOREIGN KEY/i)
  })

  it('accepts run with matching plan_id + org_id', () => {
    const sqlite = openMigrated()
    insertRun(sqlite, 'run_ok', 'org_a', 'queued')

    const row = sqlite.prepare(`SELECT org_id FROM flow_runs WHERE id = ?`).get('run_ok') as {
      org_id: string
    }
    expect(row.org_id).toBe('org_a')
  })
})

describe('flow_run_approvals schema (composite tenancy FK)', () => {
  it('rejects an approval whose org_id does not match the run org_id', () => {
    const sqlite = openMigrated()
    const now = Date.now()
    insertRun(sqlite, 'run_ok', 'org_a', 'running')

    expect(() => {
      sqlite
        .prepare(
          `INSERT INTO flow_run_approvals (id, org_id, run_id, task_id, decision, decided_by, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('appr_x', 'org_b', 'run_ok', 'gate', 'approved', 'user_1', now)
    }).toThrow(/FOREIGN KEY/i)
  })

  it("rejects decision 'bogus'", () => {
    const sqlite = openMigrated()
    const now = Date.now()
    insertRun(sqlite, 'run_ok', 'org_a', 'running')
    expect(() => {
      sqlite
        .prepare(
          `INSERT INTO flow_run_approvals (id, org_id, run_id, task_id, decision, decided_by, decided_at)
         VALUES ('appr_bad', 'org_a', 'run_ok', 'gate', 'bogus', 'user_1', ?)`,
        )
        .run(now)
    }).toThrow(/CHECK/i)
  })
})
