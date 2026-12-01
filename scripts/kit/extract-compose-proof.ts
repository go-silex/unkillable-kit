#!/usr/bin/env bun
/**
 * CP-EXTRACT compose proof — temp @kit/* app, migrations, tsc, credential-bound Hono routes.
 *
 * Env: EXTRACT_ROOT — monorepo root.
 * Exit: 0 pass · 1 fail
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { command, ExitStatus, lifecycleMain } from './lib/extract-process'
import { readCatalog } from './lib/kit-schema-input'

const ROOT = resolve(process.env.EXTRACT_ROOT ?? join(import.meta.dirname, '../..'))
const bunFlags = [
  '--no-env-file',
  `--config=${join(import.meta.dirname, '../../config/kit/bunfig.gates.toml')}`,
  '--no-install',
]

function linkAppModules(app: string) {
  // ADR-0027 D6/D7: compose against the Packages and their declared providers.
  for (const [name, provider] of Object.entries({
    '@kit/auth': 'packages/auth',
    '@kit/core': 'packages/core',
    '@kit/db': 'packages/db',
    '@kit/types': 'packages/types',
    '@types/node': 'node_modules/@types/node',
    'better-auth': 'packages/auth/node_modules/better-auth',
    'drizzle-orm': 'packages/db/node_modules/drizzle-orm',
    hono: 'packages/auth/node_modules/hono',
    zod: 'packages/core/node_modules/zod',
  })) {
    const target = join(app, 'node_modules', name)
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(realpathSync(join(ROOT, provider)), target, 'dir')
  }
}

const SQLITE_SHIM = `declare module 'bun:sqlite' {
  export class Database {
    constructor(path: string)
    exec(sql: string): void
    prepare(sql: string): {
      get(...args: unknown[]): unknown
      run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint }
      all(...args: unknown[]): unknown[]
      values(...args: unknown[]): unknown[][]
    }
    close(): void
  }
}
`

const PROOF_APP = `import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import { apiKeyPrefix, generateApiKey, hashApiKey } from '@kit/auth'
import { createBetterAuth, type KitBetterAuth } from '@kit/auth/factory'
import { createRequestAuthorization } from '@kit/auth/hono'
import { insertApiKey } from '@kit/auth/repos/keys'
import * as orgsRepo from '@kit/auth/repos/orgs'
import { kitAuthSchema } from '@kit/auth/schema'
import { createDb, type KitD1Statement } from '@kit/db'

type AppEnv = {
  Variables: { subject?: string; authMethod?: 'session' | 'api_key'; orgId?: string }
}

const MIG_DIR = process.env.KIT_MIG_DIR!

function applyMigrations(sqlite: Database) {
  sqlite.exec('PRAGMA foreign_keys = ON')
  for (const name of readdirSync(MIG_DIR).filter((f: string) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(MIG_DIR, name), 'utf8'))
  }
}

function makeD1(sqlite: Database) {
  function stmt(sql: string): KitD1Statement {
    let binds: unknown[] = []
    const s = {
      bind(...args: unknown[]) {
        binds = args
        return s
      },
      async first<T>() {
        return (sqlite.prepare(sql).get(...binds) ?? null) as T | null
      },
      async run() {
        const info = sqlite.prepare(sql).run(...binds)
        return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } }
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...binds), success: true }
      },
      async raw<T>() {
        return sqlite.prepare(sql).values(...binds) as T[][]
      },
    }
    return s
  }
  return {
    prepare(sql: string) {
      return stmt(sql)
    },
    async batch(stmts: unknown[]) {
      const out: unknown[] = []
      for (const item of stmts) {
        const statement = item as KitD1Statement // Prepared by this adapter.
        out.push(await statement.all())
      }
      return out
    },
    async exec(query: string) {
      sqlite.exec(query)
      return { count: 1, duration: 0 }
    },
  }
}

export async function runComposeProof(): Promise<void> {
  const sqlite = new Database(':memory:')
  applyMigrations(sqlite)
  const binding = makeD1(sqlite)
  const db = createDb(binding, kitAuthSchema)
  const origin = 'https://compose-proof.kit.test'
  const auth: KitBetterAuth = createBetterAuth({
    database: binding,
    secret: crypto.randomUUID() + crypto.randomUUID(),
    baseURL: origin,
    trustedOrigins: [origin],
    allowPublicSignup: true,
    cookieName: 'compose-proof-session',
    useSecureCookies: true,
  })
  const app = new Hono<AppEnv>()
  const authorization = createRequestAuthorization<AppEnv>({
    db: () => binding,
    auth: () => auth,
    keyScope: ({ method, path }, scopes) =>
      method === 'GET' && path === '/orgs/:orgId/ping' && scopes.includes('read'),
  })
  app.all('/api/auth/*', authorization.betterAuthMount, (c) => auth.handler(c.req.raw))
  app.get(
    '/orgs/:orgId/ping',
    authorization.requireOrgContext(),
    (c) => c.json({ subject: c.get('subject'), authMethod: c.get('authMethod'), orgId: c.get('orgId') }),
  )
  app.get('/outside-allowlist', authorization.requireAuth, (c) => c.body(null, 204))
  app.onError((err, c) => {
    const raw = 'status' in err ? err.status : 500
    const status = raw === 404 || raw === 401 || raw === 403 || raw === 400 ? raw : 500
    return c.json({ message: err instanceof Error ? err.message : 'error' }, status)
  })
  const request = (path: string, init?: RequestInit) => app.request(origin + path, init)
  const signup = await request('/api/auth/sign-up/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ name: 'User', email: 'user@kit.test', password: crypto.randomUUID() }),
  })
  if (signup.status !== 200) throw new Error('expected Better Auth signup 200, got ' + signup.status)
  const { user } = (await signup.json()) as { user: { id: string } }
  const cookie = signup.headers.getSetCookie()
    .find((value) => value.startsWith('__Secure-compose-proof-session='))?.split(';', 1)[0]
  if (!cookie) throw new Error('Better Auth did not issue the configured session cookie')
  const now = new Date(0)
  await orgsRepo.insertOrganization(db, {
    id: 'org-a',
    name: 'Org A',
    slug: 'org-a',
    kind: 'client',
    status: 'active',
    createdAt: now,
  })
  await orgsRepo.insertOrganization(db, {
    id: 'org-b',
    name: 'Org B',
    slug: 'org-b',
    kind: 'client',
    status: 'active',
    createdAt: now,
  })
  await orgsRepo.insertMember(db, {
    id: 'm1',
    organizationId: 'org-a',
    userId: user.id,
    role: 'member',
    createdAt: now,
  })

  const key = generateApiKey()
  await insertApiKey(db, {
    id: 'key-1',
    keyHash: await hashApiKey(key),
    keyPrefix: apiKeyPrefix(key),
    subject: user.id,
    organizationId: 'org-a',
    scopes: 'read',
    createdAt: now.getTime(),
  })

  const ownPath = '/orgs/org-a/ping'
  for (const [headers, authMethod] of [
    [new Headers({ cookie }), 'session'],
    [new Headers({ cookie, authorization: 'Bearer ' + key }), 'api_key'],
  ] as const) {
    const ok = await request(ownPath, { headers })
    if (ok.status !== 200) throw new Error('expected ' + authMethod + ' 200, got ' + ok.status)
    const body = (await ok.json()) as { subject: string; authMethod: string; orgId: string }
    if (body.subject !== user.id || body.authMethod !== authMethod || body.orgId !== 'org-a') {
      throw new Error('incorrect context for ' + authMethod)
    }
  }
  for (const [path, headers, expected] of [
    ['/orgs/org-b/ping', { cookie }, 404],
    ['/orgs/org-b/ping', { cookie, authorization: 'Bearer ' + key }, 403],
    [ownPath, { cookie, authorization: 'Bearer ' + generateApiKey() }, 401],
    ['/outside-allowlist', { cookie }, 204],
    ['/outside-allowlist', { cookie, authorization: 'Bearer ' + key }, 403],
    ['/api/auth/get-session', { cookie, authorization: 'Bearer ' + key }, 403],
    [ownPath, undefined, 401],
  ] as const) {
    const denied = await request(path, { headers: new Headers(headers) })
    if (denied.status !== expected) {
      throw new Error('expected ' + expected + ' for ' + path + ', got ' + denied.status)
    }
  }

  sqlite.close()
}

await runComposeProof()
`

let tmp: string | undefined
await lifecycleMain(
  async () => {
    try {
      // ADR-0027 D9: the catalog names the Kit SQL source, not an App journal.
      const { sourceRoot } = readCatalog(join(ROOT, 'config/kit/kit-schema-modules.json'))
      const app = mkdtempSync(join(tmpdir(), 'kit-compose-proof-'))
      tmp = app
      linkAppModules(app)
      writeFileSync(join(app, 'package.json'), '{"type":"module"}')
      writeFileSync(join(app, 'proof-app.ts'), PROOF_APP)
      writeFileSync(join(app, 'bun-sqlite.d.ts'), SQLITE_SHIM)
      writeFileSync(
        join(app, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            lib: ['ES2022', 'DOM'],
            types: ['node'],
          },
          include: ['proof-app.ts', 'bun-sqlite.d.ts'],
        }),
      )

      const tsc = await command(
        process.execPath,
        [...bunFlags, join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'],
        { cwd: app, output: 'merge' },
      )
      if (tsc.code !== 0) throw new Error(`typecheck failed\n${tsc.bytes.toString().trimEnd()}`)

      const run = await command(process.execPath, [...bunFlags, 'proof-app.ts'], {
        cwd: app,
        env: { ...process.env, KIT_MIG_DIR: join(ROOT, sourceRoot) },
        output: 'merge',
      })
      if (run.code !== 0) throw new Error(`runtime proof failed\n${run.bytes.toString().trimEnd()}`)

      console.log('extract-compose-proof: OK (typecheck + session/key credentials and org scope)')
    } catch (error) {
      if (error instanceof ExitStatus) throw error
      throw new Error(`extract-compose-proof: ${error instanceof Error ? error.message : error}`)
    }
  },
  () => {
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  },
)
