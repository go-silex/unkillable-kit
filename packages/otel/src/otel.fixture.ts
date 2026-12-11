import type { KitD1Database } from '@kit/db'
import { createMigratedSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { expect, onTestFinished } from 'vitest'
import type { OtlpKeyValueInput } from './sanitize'

export const ORG_A = 'org-a'
export const ORG_B = 'org-b'

/**
 * Migrated in-memory D1 with the given Organizations (default: active org-a and org-b). Every
 * statement must bind at most 100 parameters, like D1.
 */
export async function createOtelTestDb(
  orgs: Record<string, 'active' | 'suspended'> = { [ORG_A]: 'active', [ORG_B]: 'active' },
): Promise<KitD1Database> {
  const { d1 } = createMigratedSqliteD1(new Database(':memory:'), onTestFinished, {
    onBind: (count) => expect(count).toBeLessThanOrEqual(100),
  })
  for (const [id, status] of Object.entries(orgs)) {
    await d1
      .prepare(
        'INSERT INTO organization (id, name, slug, created_at, status) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(id, id, id, 0, status)
      .run()
  }
  return d1
}

export function str(key: string, value: string): OtlpKeyValueInput {
  return { key, value: { stringValue: value } }
}

export function nanos(ms: number): string {
  return String(BigInt(ms) * 1_000_000n)
}

export function logsRequest(logRecords: unknown[], resourceAttributes: OtlpKeyValueInput[] = []) {
  return {
    resourceLogs: [{ resource: { attributes: resourceAttributes }, scopeLogs: [{ logRecords }] }],
  }
}

export function metricsRequest(metrics: unknown[]) {
  return { resourceMetrics: [{ scopeMetrics: [{ metrics }] }] }
}
