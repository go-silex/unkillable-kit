import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { createSqliteD1 } from '@kit/db/testing'
import Database from 'better-sqlite3'
import { onTestFinished } from 'vitest'
import worker from '../index'
import type { Env } from '../platform/types'

export const starterTestOrigin = 'http://localhost:8787'
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

type SiteEnv = Env & { ASSETS?: Fetcher }

export function createStarterHttpFixture(bindings: Pick<SiteEnv, 'ASSETS'> = {}) {
  const sqlite = new Database(':memory:')
  onTestFinished(() => {
    sqlite.close()
  })
  sqlite.pragma('foreign_keys = ON')
  const directory = fileURLToPath(new URL('../../migrations/', import.meta.url))
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(`${directory}/${file}`, 'utf8'))
  }
  const env: SiteEnv = {
    DB: createSqliteD1(sqlite) as unknown as D1Database,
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
