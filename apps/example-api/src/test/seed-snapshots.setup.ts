import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDb } from '@kit/db'
import { cloneSqliteTemplate, createMigratedSqliteTemplate } from '@kit/db/testing'
import type { TestProject } from 'vitest/node'
import { schema } from '../db/schema'
import { seedDemoDatabase } from '../seed/seed-db'
import { seedTenancyDemo } from '../seed/seed-tenancy'
import { hashFixtureCredential } from './fixture-credential'

declare module 'vitest' {
  export interface ProvidedContext {
    seedSnapshotDir: string
  }
}

export default async function setup(project: TestProject) {
  const directory = mkdtempSync(join(tmpdir(), 'example-api-seeds-'))
  try {
    const migrations = join(dirname(fileURLToPath(import.meta.url)), '../../migrations')
    const template = createMigratedSqliteTemplate(migrations)
    for (const kind of ['empty', 'tenancy', 'demo-notes', 'demo-no-notes'] as const) {
      const clone = cloneSqliteTemplate(template)
      try {
        const db = createDb(clone.d1 as unknown as D1Database, schema)
        if (kind === 'tenancy') {
          await seedTenancyDemo(db, { environment: 'test', force: true }, hashFixtureCredential)
        } else if (kind !== 'empty') {
          await seedDemoDatabase(
            db,
            { notes: kind === 'demo-notes', environment: 'test' },
            hashFixtureCredential,
          )
        }
        writeFileSync(join(directory, `${kind}.sqlite`), clone.sqlite.serialize(), {
          mode: 0o400,
          flag: 'wx',
        })
      } finally {
        clone.close()
      }
    }
    project.provide('seedSnapshotDir', directory)
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
  return () => rmSync(directory, { recursive: true, force: true })
}
