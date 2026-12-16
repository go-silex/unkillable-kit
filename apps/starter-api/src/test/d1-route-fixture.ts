import { fileURLToPath, URL } from 'node:url'
import { cloneSqliteTemplate, createMigratedSqliteTemplate } from '@kit/db/testing'
import { onTestFinished } from 'vitest'
import type { Env } from '../platform/types'
import worker from '../worker'

export const starterTestOrigin = 'http://localhost:8787'
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext
const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url))

type SiteEnv = Env & { ASSETS?: Fetcher }

export function createStarterHttpFixture(bindings: Pick<SiteEnv, 'ASSETS'> = {}) {
  const { d1, close } = cloneSqliteTemplate(createMigratedSqliteTemplate(migrationsDir))
  onTestFinished(close)
  const env: SiteEnv = {
    DB: d1 as unknown as D1Database,
    ENVIRONMENT: 'test',
    BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
    BETTER_AUTH_URL: starterTestOrigin,
    CORS_ORIGINS: starterTestOrigin,
    ALLOW_PUBLIC_SIGNUP: 'true',
    ...bindings,
  }
  const request = (path: string, init?: RequestInit, requestEnv = env) =>
    worker.fetch(new Request(`${starterTestOrigin}${path}`, init), requestEnv, ctx)
  return { env, request }
}
