import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { availableParallelism, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseLock } from './deps-guard/lock'
import { checkedMountedCookies } from './root-gate-better-auth-cookies'
import { rejectAdmitShape, sqliteState } from './root-gate-better-auth-fixtures'
import { proveNonIssuer } from './root-gate-better-auth-non-issuer'
import { disableFixtureUser, protectedState, proveAdmission } from './root-gate-better-auth-state'
import { gateEnv, gateFlags, recipeTasks, rootGateLaunch } from './root-gate-recipe'

const repo = resolve(import.meta.dirname, '../..')
const app = 'apps/product-fixture'
const wrapper = 'src/better-auth.ts'
const kitManifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
const inheritedTasks = recipeTasks(kitManifest.scripts['validate:full']).filter(
  (task) => task === 'better-auth:check' || task === 'test:coverage',
)
const inherited = `${rootGateLaunch} ${inheritedTasks.join(' ')}`
const locked = parseLock(readFileSync(join(repo, 'bun.lock'), 'utf8')).find(
  (pkg) => pkg.key === 'better-auth',
)
assert.ok(locked)
// The Root gate checks lock provenance before any task: rows keep Bun's registry shape.
const row = (id: string, info: Record<string, unknown> = {}) => [
  id,
  '',
  info,
  `sha512-${'A'.repeat(86)}==`,
]
const resolution = row(`better-auth@${locked.version}`)
const otherVersion = '0.0.1'
const scripts = { typecheck: 'true', 'test:coverage': 'true' }
// Each group runs as its own tooling task, so CI can place the groups on separate shards.
// `issuers` classifies Worker targets as issuers or non-issuers; `inputs` inventories the
// release inputs of a single enrolled issuer.
const scenarios = {
  enrollment: enrollmentScenarios,
  cookies: cookieScenarios,
  issuers: issuerScenarios,
  inputs: inputScenarios,
  resolution: resolutionScenarios,
}
const launch = `bun ${gateFlags.join(' ')} --no-install run --preload ./scripts/kit/lib/hermetic-git-preload.ts scripts/kit/root-gate-better-auth.test.ts`
const group = process.argv[2] ?? ''
if (process.argv.length !== 3 || !Object.hasOwn(scenarios, group))
  throw new Error(`usage: ${launch} <${Object.keys(scenarios).join('|')}>`)
const toolingTasks = recipeTasks(kitManifest.scripts['validate:tooling'])
for (const name of Object.keys(scenarios)) {
  const task = `test:root-gate-better-auth:${name}`
  assert.ok(toolingTasks.includes(task), `validate:tooling must run ${task}`)
  assert.equal(kitManifest.scripts[task], `${launch} ${name}`)
}
const database = 'binding = "DB"\ndatabase_name = "product-fixture"\ndatabase_id = "fixture-db"\n'
const workerConfig = `name = "product-fixture"
main = "src/worker.ts"
compatibility_date = "2026-07-01"
compatibility_flags = ["nodejs_compat"]
[[d1_databases]]
${database}
[assets]
directory = "./public"
`
const withRelease = `${workerConfig}\n[[env.release.d1_databases]]\n${database}
[env.release.assets]
directory = "../web/dist"
`
const productManifest = { name: 'product-fixture', scripts }
const enrolledManifest = {
  ...productManifest,
  dependencies: { 'better-auth': '*' },
  kitBetterAuth: wrapper,
}
const projectedManifest = {
  ...enrolledManifest,
  kitBetterAuthDisableUser: 'INSERT INTO account_disabled (user_id) VALUES (?)',
}
const workspaces = {
  '': { name: 'product-root-fixture' },
  [app]: { name: 'product-fixture', dependencies: { 'better-auth': '*' } },
}
const packages = { 'better-auth': resolution }
const release: NodeJS.ProcessEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(GIT_|GITHUB_|COVERAGE_)/.test(name)),
  ),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GITHUB_REPOSITORY: 'kit/product-fixture',
  GITHUB_RUN_ID: '1',
  GITHUB_RUN_ATTEMPT: '1',
  COVERAGE_ONLY: 'apps/other',
}

const passed = /apps\/product-fixture differential fixtures passed/
// A Core run keeps about one CPU busy, running Bun, Node, Wrangler and workerd in turn. Up to four
// workspaces, one per CPU like the hosted Kit runner, replay every step of the group in parallel;
// each Core run executes once, in the first workspace that reaches it.
const workspaceCount = Math.min(availableParallelism(), 4)
const claimed = new Set<number>()
let stopped = false
let verified = 0
/** Ends a workspace's replay after another workspace failed. */
class Stopped extends Error {}
type Expectation = {
  refuses?: RegExp
  name?: string
  prints?: RegExp
  omits?: RegExp
  after?: () => void
  discovery?: boolean
  wrapped?: boolean
}
/** A Core run's exit status, receipt and output, then the scenario's own follow-up check. */
function verifyCore(
  root: string,
  status: number,
  output: string,
  { refuses, name, prints, omits, after }: Expectation,
  receiptExpected: boolean,
) {
  const context = name ? `${name}\n${output}` : output
  assert.equal(status, refuses ? 1 : 0, context)
  if (refuses) assert.match(output, refuses, name ?? 'expected core failure')
  if (receiptExpected) {
    const receipt = JSON.parse(readFileSync(join(root, 'root-core.json'), 'utf8'))
    assert.deepEqual(receipt.tasks, ['better-auth:check'])
    assert.equal(receipt.complete, !refuses)
    rmSync(join(root, 'root-core.json'))
  }
  if (prints) assert.match(output, prints, context)
  if (omits) assert.doesNotMatch(output, omits, context)
  after?.()
}
type Workspace = {
  root: string
  put(file: string, contents: string): void
  json(file: string, value: unknown): void
  core(expected?: RegExp | Expectation): Promise<void>
  enroll(): void
  alternateIssuerPackage(): void
  reached(): number
  close(): Promise<void>
}

const runtimeRunner = fileURLToPath(
  new URL('./root-gate-better-auth-runtime.test.ts', import.meta.url),
)

/** Builds the base synthetic Product tree once so replicas clone it without re-running git/schema sync. */
function createWorkspaceTemplate(roots: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'product-root-better-auth-'))
  roots.push(root)
  const modules = join(root, app, 'node_modules')
  const env: NodeJS.ProcessEnv = { ...release }
  const put = (file: string, contents: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), contents)
  }
  const json = (file: string, value: unknown) => put(file, JSON.stringify(value))
  const copy = (file: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    copyFileSync(join(repo, file), join(root, file))
  }
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
    if (result.error) throw result.error
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 0, output)
    return output.trim()
  }
  for (const file of readdirSync(join(repo, 'scripts/kit'))) {
    if (
      /^(?:root-gate(?:-.*)?|check-lock-provenance|check-release-age-excludes)\.ts$/.test(file) &&
      !file.endsWith('.test.ts')
    )
      copy(`scripts/kit/${file}`)
  }
  for (const file of [
    'config/kit/bunfig.gates.toml',
    'config/kit/lock-policy.json',
    'scripts/kit/deps-guard/lock.ts',
    'scripts/kit/deps-guard/json.ts',
    'scripts/kit/lib/jsonc-strict.ts',
    'scripts/kit/lib/kit-apps.ts',
    'scripts/kit/lib/root-gate-receipt.ts',
    'scripts/kit/lib/tooling-shards.ts',
    'scripts/kit/lib/workflow-log.ts',
    'scripts/kit/lib/checkout-ls-files.ts',
    'scripts/kit/lib/checkout-integrity.ts',
    'scripts/kit/lib/wrangler-d1.ts',
    'scripts/kit/lib/migration-order.ts',
    'scripts/kit/resolve-tree-identity.ts',
  ])
    copy(file)
  const provenance = 'scripts/kit/lock-provenance'
  cpSync(join(repo, provenance), join(root, provenance), { recursive: true })
  put(
    'scripts/kit/test-coverage.ts',
    `if (process.env.COVERAGE_LIST_ONLY === '1') console.log('apps/product-fixture')\n`,
  )
  // Root validates the Kit App roster before its first task (ADR-0027 D3): one carried Kit App.
  json('config/kit/zero-edit-zones.json', {
    protected_prefixes: ['apps/kit-fixture/'],
    omittable_apps: [],
  })
  json('apps/kit-fixture/package.json', { name: '@kit/fixture-app', private: true })
  json('package.json', {
    name: 'product-root-fixture',
    trustedDependencies: [],
    workspaces: ['apps/*', 'packages/*'],
    scripts: {
      ...scripts,
      'validate:full': inherited,
      'better-auth:check': kitManifest.scripts['better-auth:check'],
    },
  })
  mkdirSync(join(root, app), { recursive: true })
  mkdirSync(join(root, 'packages'), { recursive: true })
  symlinkSync(join(repo, 'node_modules'), join(root, 'node_modules'), 'dir')
  symlinkSync(join(repo, 'packages/db'), join(root, 'packages/db'), 'dir')
  mkdirSync(join(modules, '@fixture'), { recursive: true })
  mkdirSync(join(modules, '@kit'))
  for (const [name, provider] of [
    ['@kit/auth', 'packages/auth'],
    ['better-auth', 'packages/auth/node_modules/better-auth'],
    ['wrangler', 'node_modules/wrangler'],
  ]) {
    symlinkSync(join(repo, provider), join(modules, name), 'dir')
  }
  const synced = spawnSync(
    process.execPath,
    [
      ...gateFlags,
      '--no-install',
      'scripts/kit/kit-schema-sync.ts',
      '--app',
      join(root, app),
      '--modules',
      'core,audit',
    ],
    { cwd: repo, env: { ...env, KIT_SCHEMA_CATALOG: '' }, encoding: 'utf8' },
  )
  if (synced.error) throw synced.error
  assert.equal(synced.status, 0, `${synced.stdout}${synced.stderr}`)
  put(`${app}/wrangler.toml`, workerConfig)
  put(
    `${app}/${wrapper}`,
    `import { createBetterAuth as createKitBetterAuth } from '@kit/auth/factory'
export function createBetterAuth(env, baseURL) {
  return createKitBetterAuth({
    database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL,
    allowPublicSignup: false, trustedOrigins: [env.CORS_ORIGINS ?? baseURL],
    cookieName: env.SESSION_COOKIE_NAME, useSecureCookies: env.ENVIRONMENT === 'production',
  })
}
`,
  )
  put(
    `${app}/src/auth-consumer.ts`,
    `import { createBetterAuth as issueAuth } from './better-auth'
export function fetch(req, env) { return issueAuth(env, env.BETTER_AUTH_URL).handler(req) }
`,
  )
  put(
    `${app}/src/worker.ts`,
    'export default { fetch: () => new Response(null, { status: 503 }) }\n',
  )
  put(`${app}/src/separate.test.ts`, readFileSync(join(root, app, wrapper), 'utf8'))
  json('bun.lock', { lockfileVersion: 1, workspaces, packages })
  git('init', '-q')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'Synthetic Product',
  )
  return { root, sha: git('rev-parse', 'HEAD') }
}

/** A synthetic Product that inherits the Root gate's Better Auth Core. */
function createWorkspace(
  roots: string[],
  template: { root: string; sha: string },
  reuseTemplate: boolean,
): Workspace {
  const root = reuseTemplate
    ? template.root
    : mkdtempSync(join(tmpdir(), 'product-root-better-auth-'))
  if (!reuseTemplate) {
    roots.push(root)
    cpSync(template.root, root, { recursive: true, verbatimSymlinks: true })
  }
  const compileCache = mkdtempSync(join(tmpdir(), 'root-better-auth-test-compile-'))
  roots.push(compileCache)
  const modules = join(root, app, 'node_modules')
  const env: NodeJS.ProcessEnv = { ...release, GITHUB_SHA: template.sha }
  let reached = 0
  let discovery: ChildProcess | undefined
  let replies: AsyncIterator<string> | undefined
  let discoveryExit: Promise<void> | undefined

  async function discover() {
    if (!discovery) {
      discovery = spawn(
        process.execPath,
        [
          ...gateFlags,
          '--no-install',
          fileURLToPath(new URL('./root-gate-better-auth-discovery.test.ts', import.meta.url)),
        ],
        { cwd: root, env, stdio: ['pipe', 'inherit', 'inherit', 'pipe'] },
      )
      const { promise, resolve: resolveExit, reject } = Promise.withResolvers<void>()
      discoveryExit = promise
      discovery.once('error', reject)
      discovery.once('exit', (code) => {
        if (code === 0) resolveExit()
        else reject(new Error(`discovery process exited with status ${code}`))
      })
      replies = createInterface({ input: discovery.stdio[3] as Readable })[Symbol.asyncIterator]()
    }
    discovery.stdin!.write(`${JSON.stringify({ root, compileCache })}\n`)
    const reply = await replies!.next()
    if (reply.done) throw new Error('discovery process closed without a result')
    return JSON.parse(reply.value) as { count?: number; error?: string }
  }

  async function close() {
    if (!discovery) return
    discovery.stdin!.end()
    await discoveryExit
  }

  function put(file: string, contents: string) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), contents)
  }
  function json(file: string, value: unknown) {
    put(file, JSON.stringify(value))
  }
  async function verifyDiscovery(expectation: Expectation) {
    const result = await discover()
    if (group === 'resolution' && !result.error) assert.equal(result.count, 0)
    const output =
      result.error ?? `better-auth:check: ${result.count} shipping App composition(s) checked`
    verifyCore(root, result.error ? 1 : 0, output, expectation, false)
  }

  async function verifyRuntime(expectation: Expectation, direct: boolean) {
    const args = direct
      ? [...gateFlags, '--no-install', runtimeRunner, root, compileCache]
      : ['run', 'validate:full', '--', '--ci-group', 'core', '--receipt', 'root-core.json']
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: root,
      env: direct ? gateEnv(env) : env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    verifyCore(root, status, `${stdout}${stderr}`, expectation, !direct)
  }

  /** Replay the case unless another workspace already claimed it. The first runs Root Core. */
  async function core(expected?: RegExp | Expectation) {
    const run = reached++
    if (stopped) throw new Stopped()
    if (claimed.has(run)) return
    claimed.add(run)
    const expectation = expected instanceof RegExp ? { refuses: expected } : (expected ?? {})
    // Discovery still runs Wrangler's graph; direct runtime runs isolate ESM per case while reusing compileCache.
    if (run > 0 && (group === 'resolution' || expectation.discovery))
      await verifyDiscovery(expectation)
    else await verifyRuntime(expectation, run > 0 && !expectation.wrapped)
    verified++
  }

  /** The enrolled App that passes the differential; `enrollment` proves it, the other groups start from it. */
  function enroll() {
    put(
      `${app}/src/worker.ts`,
      `import { fetch } from './edge'
export default {
  fetch(req, env) {
    if ('ROOT_GATE_LOCAL_ONLY' in env) return new Response(null, { status: 418 })
    return fetch(req, env)
  },
}
`,
    )
    put(`${app}/src/edge.ts`, `export { fetch } from './auth-consumer'\n`)
    put(`${app}/wrangler.toml`, withRelease)
    for (const localFile of ['.dev.vars', '.dev.vars.release', '.env']) {
      put(`${app}/${localFile}`, 'ROOT_GATE_LOCAL_ONLY=fixture-canary\n')
    }
    put(
      `${app}/migrations/9999_account_disabled.sql`,
      `CREATE TABLE account_disabled (user_id TEXT PRIMARY KEY REFERENCES "user"(id));
CREATE TRIGGER guard_disabled_insert BEFORE INSERT ON "user"
WHEN NEW.disabled IS NOT 0
BEGIN
  SELECT RAISE(ABORT, 'projected');
END;
CREATE TRIGGER guard_disabled_update BEFORE UPDATE OF disabled ON "user"
WHEN NEW.disabled IS NOT EXISTS (SELECT 1 FROM account_disabled WHERE user_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'projected');
END;
CREATE TRIGGER project_disabled AFTER INSERT ON account_disabled
BEGIN
  UPDATE "user" SET disabled = 1 WHERE id = NEW.user_id;
END;
`,
    )
    json(`${app}/package.json`, projectedManifest)
  }

  /** A workspace package that issues through the Kit factory. */
  function alternateIssuerPackage() {
    put(
      'packages/alternate-issuer/issuer.ts',
      `import { createBetterAuth } from '@kit/auth/factory'
export function alternateIssuer(options) { return createBetterAuth(options) }
`,
    )
    const scope = join(root, 'packages/alternate-issuer/node_modules/@kit')
    mkdirSync(scope, { recursive: true })
    symlinkSync(join(repo, 'packages/auth'), join(scope, 'auth'), 'dir')
    json('packages/alternate-issuer/package.json', {
      name: '@fixture/alternate-issuer',
      exports: { '.': './issuer.ts', './ordinary': './ordinary.ts' },
      dependencies: { '@kit/auth': 'workspace:*' },
    })
    symlinkSync(
      join(root, 'packages/alternate-issuer'),
      join(modules, '@fixture/alternate-issuer'),
      'dir',
    )
  }

  return { root, put, json, core, enroll, alternateIssuerPackage, reached: () => reached, close }
}

async function assertProtectedStateSeesSchemaChanges() {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE "user" (id text PRIMARY KEY NOT NULL, name text NOT NULL)')
  db.exec('CREATE TABLE account (id text PRIMARY KEY NOT NULL, user_id text NOT NULL)')
  db.exec('CREATE TABLE session (id text PRIMARY KEY NOT NULL, user_id text NOT NULL)')
  db.exec(
    [
      'CREATE TABLE verification (id text PRIMARY KEY NOT NULL, identifier text NOT NULL,',
      'value text NOT NULL, expires_at integer NOT NULL, created_at integer NOT NULL,',
      'updated_at integer NOT NULL)',
    ].join(' '),
  )
  db.run("INSERT INTO \"user\" (id, name) VALUES ('u', 'n')")
  const query = {
    all: (sql: string, ...params: string[]) =>
      Promise.resolve(db.prepare(sql).all(...params) as Record<string, unknown>[]),
    run: () => Promise.resolve(),
  }
  const before = await protectedState(query)
  db.exec('ALTER TABLE "user" ADD COLUMN leaked TEXT')
  assert.notEqual(await protectedState(query), before)
  // SQLite DDL cannot take a bind parameter, so the gate rejects it at paramsCount.
  assert.equal(db.prepare('ALTER TABLE "user" ADD COLUMN other TEXT').paramsCount, 0)
  assert.equal(db.prepare('INSERT INTO account (id, user_id) VALUES (?1, ?1)').paramsCount, 1)
}

await assertProtectedStateSeesSchemaChanges()

const roots: string[] = []
const replicas: Workspace[] = []
try {
  const template = createWorkspaceTemplate(roots)
  replicas.push(
    ...Array.from({ length: workspaceCount }, (_, index) =>
      createWorkspace(roots, template, index === 0),
    ),
  )
  const results = await Promise.allSettled(
    replicas.map(async (workspace) => {
      try {
        await scenarios[group as keyof typeof scenarios](workspace)
      } catch (error) {
        stopped = true
        throw error
      }
    }),
  )
  const failure = results.find(
    (result): result is PromiseRejectedResult =>
      result.status === 'rejected' && !(result.reason instanceof Stopped),
  )
  if (failure) throw failure.reason
  const runs = replicas[0].reached()
  assert.ok(
    replicas.every((workspace) => workspace.reached() === runs) && verified === runs,
    'every workspace must reach the same Core runs, and each run must be verified once',
  )
  console.log(
    `product-root-gate: inherited Better Auth Core ${group} fixtures passed (${runs} Core runs, ${replicas.length} workspaces)`,
  )
} finally {
  await Promise.all(replicas.map((workspace) => workspace.close()))
  for (const root of roots) rmSync(root, { recursive: true, force: true })
}

async function enrollmentScenarios({ root, put, json, core, enroll }: Workspace) {
  // Inventory does not derive from the dependency declaration or the test registration.
  json(`${app}/package.json`, productManifest)
  await core(
    /apps\/product-fixture: shipping Better Auth composition must declare better-auth directly/,
  )
  json(`${app}/package.json`, { ...productManifest, dependencies: { 'better-auth': '*' } })
  await core({
    refuses: /kitBetterAuth must name the sole shipping createBetterAuth export/,
    discovery: true,
  })
  json(`${app}/package.json`, {
    ...productManifest,
    dependencies: { 'better-auth': '*' },
    kitBetterAuth: 'src/separate.test.ts',
  })
  await core({
    refuses:
      /kitBetterAuth must name the sole shipping createBetterAuth export.*src\/better-auth\.ts/,
    discovery: true,
  })
  json(`${app}/package.json`, enrolledManifest)
  const unwired = /Wrangler main src\/worker\.ts does not reach a runtime call to createBetterAuth/
  await core({ refuses: unwired, discovery: true }) // The only call is in an orphan source file.
  put(
    `${app}/src/worker.ts`,
    `import { createBetterAuth } from './better-auth'
export default { fetch: () => new Response(null, { status: 503 }) }
`,
  )
  // The reachable module imports the adapter but does not call it.
  await core({ refuses: unwired, discovery: true })
  enroll()
  await core({ prints: passed, wrapped: true })

  put(`${app}/wrangler.toml`, withRelease.replace('directory = "../web/dist"', 'directory = ""'))
  await core({
    refuses: /wrangler\.toml --env release: assets\.directory must be a non-empty string/,
    discovery: true,
  })
  put(
    `${app}/wrangler.toml`,
    withRelease.replace('directory = "../web/dist"', 'directory = "./src/auth-consumer.ts"'),
  )
  await core({
    refuses:
      /wrangler\.toml --env release: assets\.directory points to a non-directory path: .*auth-consumer\.ts/,
    discovery: true,
  })

  // Only the default target is needed to prove the disabled-User missing-field wiring;
  // SQL/trigger failure shapes exercise `disableFixtureUser` directly against migrated SQLite.
  put(`${app}/wrangler.toml`, workerConfig)
  json(`${app}/package.json`, enrolledManifest)
  await core(/disabled User: declare kitBetterAuthDisableUser .*projected/)
  disableUserComparisonScenarios()

  // Product admission is not Better Auth state. Without the field the mount returns 401.
  // The session trigger makes the in-memory issuer refuse that same User. A pass proves the
  // admission statement ran on the mounted targets and in each differential issuer.
  put(
    `${app}/migrations/9998_product_admission.sql`,
    'CREATE TABLE product_admission (user_id TEXT PRIMARY KEY REFERENCES "user"(id));\n',
  )
  const admit = 'INSERT INTO product_admission (user_id) VALUES (?1);'
  const rewriteVerification = [
    'CREATE TRIGGER rewrite_protected AFTER INSERT ON product_admission',
    'BEGIN',
    '  INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)',
    "  VALUES ('side-effect', 'side-effect', 'side-effect', 1, 1, 1);",
    'END;',
    '',
  ].join('\n')
  await admissionComparisonScenarios(rewriteVerification)
  put(
    `${app}/migrations/202612161030_require_admission.sql`,
    `ALTER TABLE product_admission ADD COLUMN note TEXT;
CREATE TRIGGER require_product_admission BEFORE INSERT ON session
WHEN NOT EXISTS (SELECT 1 FROM product_admission WHERE user_id = NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'unadmitted');
END;
`,
  )
  put(
    `${app}/src/auth-consumer.ts`,
    `import { createBetterAuth as issueAuth } from './better-auth'
export async function fetch(req, env) {
  const auth = issueAuth(env, env.BETTER_AUTH_URL)
  if (new URL(req.url).pathname === '/api/auth/sign-in/email') {
    const admitted = await env.DB.prepare('SELECT 1 AS ok FROM product_admission LIMIT 1').first()
    if (!admitted) return new Response(null, { status: 401 })
  }
  return auth.handler(req)
}
`,
  )
  json(`${app}/package.json`, enrolledManifest)
  await core({
    refuses: /mounted Better Auth sign-in failed: HTTP 401.*declares kitBetterAuthAdmitUser/,
    name: 'admit User: mount refuses a User without product admission',
  })
  const journal = `${app}/journal`
  mkdirSync(join(root, journal), { recursive: true })
  for (const name of readdirSync(join(root, app, 'migrations'))) {
    if (!name.endsWith('.sql')) continue
    copyFileSync(join(root, app, 'migrations', name), join(root, journal, name))
  }
  put(`${journal}/9999_rewrite_verification.sql`, rewriteVerification)
  put(
    `${app}/wrangler.toml`,
    [
      'name = "product-fixture"',
      'main = "src/worker.ts"',
      'compatibility_date = "2026-07-01"',
      'compatibility_flags = ["nodejs_compat"]',
      '[[d1_databases]]',
      database.trimEnd(),
      '[assets]',
      'directory = "./public"',
      '',
      '[[env.release.d1_databases]]',
      database.trimEnd(),
      'migrations_dir = "journal"',
      '[env.release.assets]',
      'directory = "../web/dist"',
      '',
    ].join('\n'),
  )
  json(`${app}/package.json`, { ...projectedManifest, kitBetterAuthAdmitUser: admit })
  await core({
    refuses:
      /mounted issuer \(.*--env release\)[\s\S]*kitBetterAuthAdmitUser must leave Better Auth/,
    name: 'admit User: mounted journal trigger changes protected state',
  })
  put(`${app}/wrangler.toml`, withRelease)
  await core({ prints: passed, name: 'admit User: mixed-width migration replay' })
}

function disableUserComparisonScenarios() {
  const seed = (extraSql = '') => {
    const db = new Database(':memory:')
    db.exec(
      [
        'CREATE TABLE user (id TEXT PRIMARY KEY, disabled INTEGER NOT NULL DEFAULT 0);',
        'CREATE TABLE session (id TEXT PRIMARY KEY, token TEXT NOT NULL, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);',
        'CREATE TABLE account_disabled (user_id TEXT PRIMARY KEY REFERENCES user(id));',
        'CREATE TRIGGER disable_projected_user AFTER INSERT ON account_disabled BEGIN UPDATE user SET disabled = 1 WHERE id = NEW.user_id; END;',
        "INSERT INTO user (id, disabled) VALUES ('u', 0);",
        "INSERT INTO session (id, token, user_id, expires_at) VALUES ('s', 'tok', 'u', 999999);",
        extraSql,
      ].join('\n'),
    )
    return db
  }
  const identity = { subject: 'u', sessionId: 's' }
  {
    using db = seed()
    disableFixtureUser(db, projectedManifest.kitBetterAuthDisableUser, identity, 'disabled User')
  }
  const cases = [
    [
      'DELETE FROM account_disabled WHERE user_id = ?',
      '',
      /disabled User: kitBetterAuthDisableUser must disable the User/,
      'no-op statement does not disable user',
    ],
    [
      `${projectedManifest.kitBetterAuthDisableUser}; SELECT 1;`,
      '',
      /disabled User: kitBetterAuthDisableUser must be one SQL statement/,
      'multi-statement SQL',
    ],
    [
      projectedManifest.kitBetterAuthDisableUser,
      'CREATE TRIGGER expire_disabled_session AFTER INSERT ON account_disabled BEGIN UPDATE session SET expires_at = 0 WHERE user_id = NEW.user_id; END;',
      /disabled User: kitBetterAuthDisableUser must keep the session and leave its token/,
      'trigger modifies session expiry',
    ],
  ] as const
  for (const [sql, extraSql, diagnostic, name] of cases) {
    using db = seed(extraSql)
    assert.throws(
      () => disableFixtureUser(db, sql, identity, 'disabled User'),
      diagnostic,
      `disabled User: ${name}`,
    )
  }
}

async function admissionComparisonScenarios(rewriteVerification: string) {
  const cases = [
    [
      "INSERT INTO product_admission (user_id) VALUES ('fixed')",
      /kitBetterAuthAdmitUser must be one SQL statement with exactly one bind parameter/,
      'zero params',
    ],
    [
      'UPDATE product_admission SET user_id = ? WHERE user_id = ?',
      /kitBetterAuthAdmitUser must be one SQL statement with exactly one bind parameter/,
      'two params',
    ],
    [
      'INSERT INTO product_admission (user_id) VALUES (?1); SELECT 1;',
      /kitBetterAuthAdmitUser must be one SQL statement with no internal semicolons/,
      'two statements',
    ],
    [
      "UPDATE user SET name = 'x' WHERE id = ?",
      /kitBetterAuthAdmitUser must leave Better Auth/,
      'changes user',
    ],
    [
      "UPDATE account SET scope = 'x' WHERE user_id = ?",
      /kitBetterAuthAdmitUser must leave Better Auth/,
      'changes account',
    ],
    [
      "INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) VALUES ('admit-session', 1, 'admit-token', 1, 1, ?)",
      /kitBetterAuthAdmitUser must not create a session/,
      'inserts session',
    ],
    [
      'INSERT INTO product_admission (user_id) VALUES (?1);',
      /kitBetterAuthAdmitUser must leave Better Auth/,
      'trigger changes verification',
      true,
    ],
  ] as const
  for (const [sql, diagnostic, name, trigger] of cases) {
    using db = new Database(':memory:')
    db.exec(
      [
        'CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT);',
        'CREATE TABLE account (id TEXT PRIMARY KEY, user_id TEXT, scope TEXT);',
        'CREATE TABLE session (id TEXT PRIMARY KEY, expires_at INTEGER, token TEXT, created_at INTEGER, updated_at INTEGER, user_id TEXT);',
        'CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT, value TEXT, expires_at INTEGER, created_at INTEGER, updated_at INTEGER);',
        'CREATE TABLE product_admission (user_id TEXT PRIMARY KEY REFERENCES user(id));',
        "INSERT INTO user VALUES ('u', 'name');",
        "INSERT INTO account VALUES ('a', 'u', 'original');",
      ].join('\n'),
    )
    if (trigger) db.exec(rewriteVerification)
    await assert.rejects(
      async () => {
        rejectAdmitShape(db, sql, 'kitBetterAuthAdmitUser')
        await proveAdmission(sqliteState(db), sql, 'u', 'kitBetterAuthAdmitUser')
      },
      diagnostic,
      `admit User: ${name}`,
    )
  }
}

function cookieComparisonScenarios() {
  type CookieCase = {
    name: string
    secure?: boolean
    modify(headers: Headers, original: string[], logical: string): void
    failure?: RegExp
    expected?: string
  }
  function replace(headers: Headers, fields: string[]) {
    headers.delete('Set-Cookie')
    for (const field of fields) headers.append('Set-Cookie', field)
  }
  const session = 'better-auth.session_token'
  const remember = 'better-auth.dont_remember'
  const cases: CookieCase[] = [
    {
      name: 'allows unrelated cookies, a near-match, and Expires with a comma',
      modify(headers) {
        headers.append('Set-Cookie', 'app_locale=fr; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/')
        headers.append('Set-Cookie', `${session}.display=compact; Path=/`)
      },
      expected: `${session}=signed; ${remember}=true; app_locale=fr; ${session}.display=compact`,
    },
    {
      name: 'allows reordered attributes and cookies',
      modify(headers, original) {
        replace(
          headers,
          original
            .map((field) => {
              const [pair, ...attrs] = field.split(';')
              return [pair, ...attrs.reverse()].join(';')
            })
            .reverse(),
        )
      },
      expected: `${remember}=true; ${session}=signed`,
    },
    {
      name: 'refuses omission of the non-session issuer cookie',
      modify(headers, original) {
        replace(
          headers,
          original.filter((field) => !/^(?:__Host-)?better-auth\.dont_remember=/.test(field)),
        )
      },
      failure: /mounted Better Auth omitted an issuer cookie/,
    },
    {
      name: 'refuses a rewritten issuer cookie attribute',
      modify(headers, original) {
        replace(headers, [
          original[0].replace(/;\s*Path=\/(?=;|$)/i, '; Path=/elsewhere'),
          ...original.slice(1),
        ])
      },
      failure: /mounted Better Auth rewrote an issuer cookie/,
    },
    {
      name: 'refuses a rewritten issuer cookie value',
      modify(headers, original) {
        replace(headers, [original[0].replace(/[=][^;]*/, '=rewritten'), ...original.slice(1)])
      },
      failure: /mounted Better Auth rewrote an issuer cookie/,
    },
    {
      name: 'refuses a duplicate issuer cookie',
      modify(headers, original) {
        headers.append('Set-Cookie', original[0])
      },
      failure: /mounted Better Auth duplicated an issuer cookie/,
    },
    ...(
      [
        ['a prefixed spelling', '__Secure-', '', false],
        ['an unprefixed spelling', '', '', true],
        ['an unprefixed chunk', '', '.0', false],
        ['a prefixed chunk', '__Host-', '.1', false],
      ] as const
    ).map(
      ([name, prefix, suffix, secure]) =>
        ({
          name: `refuses ${name} in an issuer cookie family`,
          secure,
          modify(headers, _original, logical) {
            headers.append('Set-Cookie', `${prefix}${logical}${suffix}=other; Path=/`)
          },
          failure: /mounted Better Auth added a cookie in an issuer cookie family/,
        }) as CookieCase,
    ),
  ]
  for (const test of cases) {
    const prefix = test.secure ? '__Host-' : ''
    const original = [
      `${prefix}${session}=signed; Path=/; HttpOnly; SameSite=Lax`,
      `${prefix}${remember}=true; Path=/; HttpOnly; SameSite=Lax`,
    ]
    const headers = new Headers()
    for (const field of original) headers.append('Set-Cookie', field)
    test.modify(headers, original, session)
    const compare = () => checkedMountedCookies(original, headers.getSetCookie())
    if (test.failure) assert.throws(compare, test.failure, test.name)
    else assert.equal(compare(), test.expected, test.name)
  }
}

async function cookieScenarios({ root, put, core, enroll }: Workspace) {
  cookieComparisonScenarios()
  enroll()
  put(`${app}/wrangler.toml`, workerConfig)
  for (const [name, modify, failure] of [
    [
      'allows unrelated App cookies through the mounted issuer',
      `mounted.headers.append('Set-Cookie', 'app_locale=fr; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/')
       mounted.headers.append('Set-Cookie', name + '.display=compact; Path=/')`,
    ],
    [
      'refuses a rewritten issuer cookie attribute through the mounted issuer',
      `replaceCookies([original[0].replace(/;\\s*Path=\\/(?=;|$)/i, '; Path=/elsewhere'), ...original.slice(1)])`,
      /mounted Better Auth rewrote an issuer cookie/,
    ],
  ] as const) {
    put(
      `${app}/src/auth-consumer.ts`,
      `import { createBetterAuth as issueAuth } from './better-auth'
export async function fetch(req, env) {
  const auth = issueAuth({ ...env, ENVIRONMENT: '' }, env.BETTER_AUTH_URL)
  req = new Request(req, { body: JSON.stringify({ ...await req.json(), rememberMe: false }) })
  const response = await auth.handler(req)
  const original = response.headers.getSetCookie()
  if (original.length === 0) return response
  const mounted = new Response(response.body, response)
  const replaceCookies = (fields) => {
    mounted.headers.delete('Set-Cookie')
    for (const field of fields) mounted.headers.append('Set-Cookie', field)
  }
  const name = original[0].slice(0, original[0].indexOf('='))
  ${modify}
  return mounted
}
`,
    )
    await core({ refuses: failure, name, prints: failure ? undefined : passed })
  }

  put(
    `${app}/src/auth-consumer.ts`,
    `import { createBetterAuth as issueAuth } from './better-auth'
export function fetch(req, env) { return issueAuth(env, env.BETTER_AUTH_URL).handler(req) }
`,
  )
  put(
    `${app}/wrangler.toml`,
    `${workerConfig}\n[[env.production.d1_databases]]\n${database}
[env.production.vars]
DISABLE_PASSWORD_AUTH = "true"
`,
  )
  const source = readFileSync(join(root, app, wrapper), 'utf8')
  put(
    `${app}/${wrapper}`,
    source.replace(
      '    allowPublicSignup: false,',
      "    disablePasswordAuth: env.DISABLE_PASSWORD_AUTH === 'true',\n    allowPublicSignup: false,",
    ),
  )
  await core({
    name: 'accepts a passwordless production issuer alongside the password-on default',
    prints: passed,
  })
  put(`${app}/${wrapper}`, source)
  await core({
    name: 'refuses a production issuer that ignores its passwordless declaration',
    refuses:
      /mounted issuer \(.*wrangler\.toml --env production\) failed:[\s\S]*password authentication disabled; expected HTTP 404/,
  })
}

/**
 * The non-issuer probe's request matrix, against an in-process loopback listener instead of a
 * mounted Worker. `issuers` keeps one mounted Core run for each refusal.
 */
async function nonIssuerProbeScenarios() {
  const probes = [
    ['POST', '/api/auth/sign-in/email'],
    ['GET', '/api/auth/get-session'],
    ['GET', '/api/auth/ok'],
  ] as const
  const credentials = { email: 'non-issuer@example.invalid', password: crypto.randomUUID() }
  async function prove(
    respond: (request: IncomingMessage, response: ServerResponse) => void,
    vars?: Record<string, unknown>,
  ) {
    const seen: string[] = []
    const server = createServer((request, response) => {
      const { host, 'mf-route-override': worker, 'mf-original-url': original } = request.headers
      seen.push(`${request.method} ${host} ${request.url} ${worker} ${original}`)
      request.resume()
      request.once('end', () => respond(request, response))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo
    const runtime = {
      ready: Promise.resolve(new URL(`http://127.0.0.1:${port}`)),
      getWorker: async () => undefined,
    }
    try {
      // The mounted non-issuer cases prove the session check through D1.
      await proveNonIssuer(runtime, 'mcp-fixture', { vars }, credentials, undefined)
      return seen
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }
  // Each probe addresses the named Worker on each declared origin, with that origin's Host.
  const publicOrigin = 'https://mcp-fixture.example.invalid'
  assert.deepEqual(
    await prove((_, response) => response.writeHead(404).end(), { MCP_PUBLIC_URL: publicOrigin }),
    ['https://root-fixture.example.invalid', publicOrigin].flatMap((origin) =>
      probes.map(
        ([method, path]) =>
          `${method} ${new URL(origin).host} ${path} mcp-fixture ${new URL(path, origin).href}`,
      ),
    ),
  )
  for (const [method, path] of probes) {
    await assert.rejects(
      prove((request, response) => response.writeHead(request.url === path ? 200 : 404).end()),
      new RegExp(`${method} ${path}: expected HTTP 404`),
      `refuses a non-404 response on the non-issuer ${path} probe`,
    )
    await assert.rejects(
      prove((request, response) =>
        response
          .writeHead(404, request.url === path ? { 'Set-Cookie': 'leak=1; Path=/' } : {})
          .end(),
      ),
      new RegExp(`${method} ${path}: issued Set-Cookie`),
      `refuses a cookie on the non-issuer ${path} probe`,
    )
  }
}

async function issuerScenarios({ root, put, json, core, enroll }: Workspace) {
  await nonIssuerProbeScenarios()
  enroll()
  symlinkSync(join(repo, 'packages/auth/node_modules/hono'), join(root, app, 'node_modules/hono'))

  // A second Worker shares the enrolled composition but does not mount its HTTP handler.
  json(`${app}/package.json`, {
    ...projectedManifest,
    kitBetterAuthNonIssuers: ['wrangler.mcp.toml'],
  })
  put(
    `${app}/wrangler.mcp.toml`,
    withRelease.replace('main = "src/worker.ts"', 'main = "src/mcp-worker.ts"'),
  )
  put(
    `${app}/src/shared.ts`,
    `import { createBetterAuth } from './better-auth'
export function internalAuth(env) { return createBetterAuth(env, env.BETTER_AUTH_URL) }
export function response() { return new Response(null, { status: 404 }) }
`,
  )
  const nonIssuer = `import { originGuard } from '@kit/auth/hono'
import { Hono } from 'hono'
import { internalAuth, response } from './shared'
const app = new Hono()
app.use('*', originGuard)
app.onError((error, c) => c.json({ message: error.message }, error.status ?? 500))
app.get('/internal', (c) => c.env.USE_AUTH ? new Response(typeof internalAuth(c.env).api) : response())
export default app
`
  const mountedIssuer = `import { internalAuth } from './shared'
export function fetch(req, env) { return internalAuth(env).handler(req) }
`
  put(`${app}/src/auth-consumer.ts`, mountedIssuer)
  put(`${app}/src/mcp-worker.ts`, nonIssuer)
  await core({ name: 'accepts a declared non-issuer sharing the enrolled composition' })
  put(
    `${app}/src/auth-consumer.ts`,
    `import { internalAuth } from './shared'
export function fetch(req, env) { return new Response(typeof internalAuth(env).handler, { status: 404 }) }
`,
  )
  await core({
    refuses: /mounted issuer \(.*\/wrangler\.toml\) failed:[\s\S]*sign-in failed: HTTP 404/,
    name: 'still requires the API mount when a non-issuer is declared',
  })
  put(`${app}/src/auth-consumer.ts`, mountedIssuer)

  // Multi-env acceptance already passed above; default targets suffice for non-env checks.
  const mcpWorkerConfig = workerConfig.replace(
    'main = "src/worker.ts"',
    'main = "src/mcp-worker.ts"',
  )
  put(`${app}/wrangler.toml`, workerConfig)
  put(`${app}/wrangler.mcp.toml`, mcpWorkerConfig)

  // Undeclared targets retain the positive mounted-issuer proof, even with a shared graph.
  json(`${app}/package.json`, projectedManifest)
  await core({
    refuses: /mounted issuer \(.*wrangler\.mcp\.toml\) failed:[\s\S]*sign-in failed: HTTP 404/,
    name: 'refuses an ambiguous unlisted target',
  })
  put(`${app}/src/mcp-worker.ts`, "export { default } from './worker'\n")
  await core({ name: 'accepts a second unlisted issuer with the positive proof' })

  const declared = { ...projectedManifest, kitBetterAuthNonIssuers: ['wrangler.mcp.toml'] }
  json(`${app}/package.json`, declared)
  await core({
    refuses: /non-issuer \(.*wrangler\.mcp\.toml\) failed:[\s\S]*expected HTTP 404/,
    name: 'refuses a declared non-issuer serving Better Auth',
  })
  put(`${app}/src/mcp-worker.ts`, nonIssuer)

  // Classification applies to every environment, not just the default Worker.
  put(
    `${app}/src/mcp-release.ts`,
    `import { internalAuth } from './shared'
export default { fetch(req, env) {
  const url = new URL(req.url)
  if (url.origin === env.MCP_PUBLIC_URL && req.headers.get('Host') === url.host)
    return internalAuth(env).handler(req)
  return new Response(null, { status: 404 })
} }
`,
  )
  put(
    `${app}/wrangler.mcp.toml`,
    withRelease
      .replace('main = "src/worker.ts"', 'main = "src/mcp-worker.ts"')
      .replace(
        '[[env.release.d1_databases]]',
        '[env.release]\nmain = "src/mcp-release.ts"\n[env.release.vars]\nMCP_PUBLIC_URL = "https://mcp-fixture.example.invalid"\nBETTER_AUTH_URL = "https://mcp-fixture.example.invalid"\n[[env.release.d1_databases]]',
      )
      .concat('\n[dev]\nhost = "local-proxy.example.invalid"\n'),
  )
  await core({
    refuses:
      /non-issuer \(.*wrangler\.mcp\.toml --env release\) failed:[\s\S]*expected HTTP 404[\s\S]*200 !== 404/,
    name: 'refuses a named non-issuer mounting Better Auth on the public Host despite dev.host',
  })
  put(`${app}/wrangler.mcp.toml`, mcpWorkerConfig)

  put(`${app}/src/__fixtures__/mcp-extra-issuer.ts`, `export { betterAuth } from 'better-auth'\n`)
  put(
    `${app}/src/mcp-worker.ts`,
    `import { betterAuth } from './__fixtures__/mcp-extra-issuer'
export default { fetch(req, env) {
  if (env.USE_OTHER_ISSUER) return betterAuth({}).handler(req)
  return new Response(null, { status: 404 })
} }
`,
  )
  await core({
    refuses: /Wrangler release includes an extra Better Auth issuer: .*mcp-extra-issuer\.ts/,
    name: 'scans the declared non-issuer for an additional issuer',
  })
  rmSync(join(root, app, 'src/__fixtures__/mcp-extra-issuer.ts'))

  // The mounted Worker on one probe path; nonIssuerProbeScenarios covers every path.
  const probePath = '/api/auth/get-session'
  put(
    `${app}/src/mcp-worker.ts`,
    `export default { fetch(req) {
  return new Response(null, { status: new URL(req.url).pathname === ${JSON.stringify(probePath)} ? 200 : 404 })
} }
`,
  )
  await core({
    refuses:
      /non-issuer \(.*wrangler\.mcp\.toml\) failed:[\s\S]*GET \/api\/auth\/get-session: expected HTTP 404/,
    name: `refuses a non-404 response on the non-issuer ${probePath} probe`,
  })
  put(
    `${app}/src/mcp-worker.ts`,
    `export default { fetch(req) {
  return new URL(req.url).pathname === ${JSON.stringify(probePath)}
    ? new Response(null, { status: 404, headers: { 'Set-Cookie': 'leak=1; Path=/' } })
    : new Response(null, { status: 404 })
} }
`,
  )
  await core({
    refuses:
      /non-issuer \(.*wrangler\.mcp\.toml\) failed:[\s\S]*GET \/api\/auth\/get-session: issued Set-Cookie/,
    name: `refuses a cookie on the non-issuer ${probePath} probe`,
  })
  put(
    `${app}/src/mcp-worker.ts`,
    `export default { async fetch(req, env) {
  if (new URL(req.url).pathname === '/api/auth/sign-in/email') {
    await env.DB.prepare(
      "INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id) SELECT 'rogue', 9999999999999, 'rogue', 1, 1, id FROM user LIMIT 1"
    ).run()
  }
  return new Response(null, { status: 404 })
} }
`,
  )
  await core({
    refuses: /non-issuer \(.*wrangler\.mcp\.toml\) failed:[\s\S]*created a Better Auth session/,
    name: 'refuses a non-issuer that writes a session while returning 404',
  })

  for (const [entries, diagnostic] of [
    [['wrangler.missing.toml'], /must name an existing App-root Wrangler config/],
    [['wrangler.mcp.toml', 'wrangler.mcp.toml'], /lists .* more than once/],
    [['wrangler.toml', 'wrangler.mcp.toml'], /must leave at least one Better Auth issuer config/],
  ] as const) {
    json(`${app}/package.json`, { ...projectedManifest, kitBetterAuthNonIssuers: entries })
    await core({
      refuses: diagnostic,
      name: `refuses invalid non-issuer declarations: ${entries.join(', ')}`,
      discovery: true,
    })
  }
}

async function inputScenarios({ root, put, core, enroll, alternateIssuerPackage }: Workspace) {
  // The single enrolled issuer: `issuers` covers additional targets.
  enroll()
  put(`${app}/wrangler.toml`, workerConfig)

  // The attestation exempts only the proven Kit call, not more issuer code in that file.
  const enrolledSource = readFileSync(join(root, app, wrapper), 'utf8')
  const extraIssuerInComposition =
    /Wrangler release includes an extra Better Auth issuer: .*src\/better-auth\.ts/
  put(
    `${app}/${wrapper}`,
    `import { betterAuth as anotherIssuer } from 'better-auth'\n${enrolledSource.replace(
      '  return createKitBetterAuth({',
      '  if (env.USE_ALTERNATE) anotherIssuer({ baseURL })\n  return createKitBetterAuth({',
    )}`,
  )
  await core(extraIssuerInComposition)
  put(
    `${app}/${wrapper}`,
    enrolledSource.replace(
      '  return createKitBetterAuth({',
      '  if (env.USE_ALTERNATE) { const alias = createKitBetterAuth; alias({ baseURL }) }\n  return createKitBetterAuth({',
    ),
  )
  await core(extraIssuerInComposition)
  put(`${app}/${wrapper}`, enrolledSource)

  // Wrangler independently stages matching modules, even when the entry never imports them.
  const withStaged = `${workerConfig.replace(
    '[[d1_databases]]',
    'find_additional_modules = true\nbase_dir = "src"\n[[d1_databases]]',
  )}\n[[rules]]\ntype = "ESModule"\nglobs = ["**/*.part"]\nfallthrough = true\n[[rules]]\ntype = "Text"\nglobs = ["**/staged-data.js"]\nfallthrough = true\n`
  put(`${app}/wrangler.toml`, withStaged)
  put(`${app}/src/__fixtures__/dist/staged-data.js`, 'not executable source\n')
  await core({ wrapped: true })
  put(`${app}/src/__fixtures__/staged-issuer.part`, "export { betterAuth } from 'better-auth'\n")
  await core(/Wrangler release includes an extra Better Auth issuer: .*staged-issuer\.part/)
  rmSync(join(root, app, 'src/__fixtures__/staged-issuer.part'))
  put(`${app}/src/__fixtures__/dist/staged-generated.part`, 'export const embedded = true\n')
  await core(/Cannot inventory opaque Worker inputs.*staged-generated\.part/)

  // Enrolled Workers also fail before executing an unsupported build command.
  put(`${app}/wrangler.toml`, `${withRelease}\n[build]\ncommand = "touch enrolled-build-ran"\n`)
  await core({
    refuses: /Cannot inventory opaque Worker inputs.*without build\.command/,
    after: () => assert.equal(existsSync(join(root, app, 'enrolled-build-ran')), false),
  })
  put('packages/opaque-enrolled/package.json', '{"name":"opaque-enrolled"}')
  put(
    'packages/opaque-enrolled/dist/index.js',
    'export function enabled(req) { return req.method !== "CONNECT" }\n',
  )
  const edge = `${app}/src/edge.ts`
  put(
    edge,
    `import { enabled } from '../../../packages/opaque-enrolled/dist/index.js'
import { fetch as handle } from './auth-consumer'
export function fetch(req, env) { return enabled(req) ? handle(req, env) : new Response(null) }
`,
  )
  put(`${app}/wrangler.toml`, workerConfig)
  await core(/Cannot inventory opaque Worker inputs: .*opaque-enrolled\/dist\/index\.js/)

  // Fixture-looking paths are ignored during source discovery, but not when Wrangler ships them.
  put(
    `${app}/src/__fixtures__/retained-issuer.test.ts`,
    `import { betterAuth } from 'better-auth'
export function issue(req) { return betterAuth({}).handler(req) }
`,
  )
  put(
    edge,
    `import { issue } from './__fixtures__/retained-issuer.test'
import { fetch as handle } from './auth-consumer'
export function fetch(req, env) { return env.USE_FIXTURE_ISSUER ? issue(req) : handle(req, env) }
`,
  )
  await core(
    /Wrangler release includes an extra Better Auth issuer: .*__fixtures__\/retained-issuer\.test\.ts/,
  )
  put(edge, `export { fetch } from './auth-consumer'\n`)

  // This release environment calls the enrolled composition, but sends a genuine, compatible
  // cookie from a different instance. Neither call reachability nor successful sign-in is proof.
  const releaseWithAlternate = withRelease.replace(
    '[[env.release.d1_databases]]',
    '[env.release]\nmain = "src/alternate-worker.ts"\n[[env.release.d1_databases]]',
  )
  const alternateFlag = (value: string) =>
    releaseWithAlternate.replace(
      '[[env.release.d1_databases]]',
      `[env.release.vars]\nWRONG_ISSUER = ${JSON.stringify(value)}\n[[env.release.d1_databases]]`,
    )
  put(`${app}/wrangler.toml`, alternateFlag('true'))
  put(
    `${app}/src/alternate-worker.ts`,
    "import { fetch } from './alternate-consumer'\nexport default { fetch }\n",
  )
  alternateIssuerPackage()
  put(
    `${app}/src/alternate-consumer.ts`,
    `import { createBetterAuth as issueAuth } from './better-auth'
import { alternateIssuer } from '../../../packages/alternate-issuer/issuer'
export function fetch(req, env) {
  const baseURL = env.BETTER_AUTH_URL
  const enrolled = issueAuth(env, baseURL)
  if (!env.WRONG_ISSUER) return enrolled.handler(req)
  return alternateIssuer({
    database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL,
    allowPublicSignup: false, trustedOrigins: [env.CORS_ORIGINS],
  }).handler(req)
}
`,
  )
  await core({
    refuses: /--env release\) failed:[\s\S]*mounted Better Auth cookie lacks provenance/,
    name: 'refuses a compatible cookie from another issuer',
  })
  // Mounted sign-in now succeeds, but another live branch still provisions an extra issuer.
  put(`${app}/wrangler.toml`, alternateFlag(''))
  await core(
    /Wrangler release includes an extra Better Auth issuer: .*alternate-issuer\/issuer\.ts/,
  )

  put(
    `${app}/src/configured-issuer.ts`,
    "export function createBetterAuth() { throw new Error('wrong configured issuer') }\n",
  )
  put(
    `${app}/wrangler.toml`,
    `${workerConfig}\n[alias]\n"@kit/auth/factory" = "./src/configured-issuer.ts"\n`,
  )
  await core(/Wrangler build did not resolve the enrolled composition to the installed Kit factory/)

  put(
    `${app}/src/configured-better-auth.ts`,
    "export function betterAuth() { throw new Error('wrong configured Better Auth') }\n",
  )
  put(
    `${app}/wrangler.toml`,
    `${workerConfig}\n[alias]\n"better-auth/minimal" = "./src/configured-better-auth.ts"\n`,
  )
  await core(
    /Wrangler build resolved better-auth\/minimal outside the installed Better Auth package/,
  )
}

async function resolutionScenarios({ root, put, json, core, alternateIssuerPackage }: Workspace) {
  alternateIssuerPackage()

  // An unenrolled Worker may use the client and refer to the workspace issuer's types.
  put(`${app}/wrangler.toml`, workerConfig)
  put(`${app}/${wrapper}`, 'export {}\n')
  const unenrolled = {
    ...productManifest,
    dependencies: { '@fixture/alternate-issuer': 'workspace:*' },
  }
  json(`${app}/package.json`, unenrolled)
  put(
    `${app}/src/worker.ts`,
    `import type * as Issuer from '@fixture/alternate-issuer'
import { createAuthClient } from 'better-auth/client'
export default { fetch: () => Response.json(typeof createAuthClient) }
`,
  )
  await core({ omits: passed })

  // Only the named release entrypoint imports this key. Default package
  // resolution selects an inert module; Wrangler's configured alias selects the issuer.
  put(
    'packages/alternate-issuer/ordinary.ts',
    'export function alternateIssuer() { return { handler: () => new Response(null) } }\n',
  )
  put(
    `${app}/src/release.ts`,
    `import { alternateIssuer } from '@fixture/alternate-issuer/ordinary'
export default { fetch: (request, env) => alternateIssuer(env).handler(request) }
`,
  )
  const distinctRelease = `${workerConfig}\n[env.release]\nmain = "src/release.ts"\n[[env.release.d1_databases]]\n${database}`
  put(`${app}/wrangler.toml`, distinctRelease)
  await core({ omits: passed })
  put(
    `${app}/wrangler.toml`,
    `${distinctRelease}\n[alias]\n"@fixture/alternate-issuer/ordinary" = "../../packages/alternate-issuer/issuer.ts"\n`,
  )
  const missingDependency =
    /apps\/product-fixture: shipping Better Auth composition must declare better-auth directly/
  await core(missingDependency)

  // Resolution can also target a package export directly, with no shared wrapper.
  const aliasSource = '@fixture/alternate-issuer/ordinary'
  function useReleaseImport(source: string, name: string) {
    put(
      `${app}/src/release.ts`,
      `import { ${name} as selected } from ${JSON.stringify(source)}
export default { fetch: () => Response.json(typeof selected) }
`,
    )
  }
  function useReleaseAlias(entry: string) {
    put(
      `${app}/wrangler.toml`,
      `${distinctRelease}\n[alias]\n"${aliasSource}" = ${JSON.stringify(entry)}\n`,
    )
  }
  for (const [specifier, imported, error] of [
    ['better-auth/client', 'createAuthClient', undefined],
    ['better-auth', 'betterAuth', missingDependency],
    ['better-auth/minimal', 'betterAuth', missingDependency],
    ['@kit/auth/factory', 'createBetterAuth', missingDependency],
    ['better-auth', 'getBaseURL', undefined],
    ['@kit/auth/factory', 'hashVerificationIdentifier', undefined],
  ] as const) {
    useReleaseImport(aliasSource, imported)
    useReleaseAlias(Bun.resolveSync(specifier, join(root, app)))
    await core(error)
  }
  put(`${app}/wrangler.toml`, distinctRelease)
  for (const [specifier, helper] of [
    ['better-auth', 'getBaseURL'],
    ['@kit/auth/factory', 'hashVerificationIdentifier'],
  ] as const) {
    useReleaseImport(specifier, helper)
    await core()
  }

  function useNamespace(source: string, expression: string, helpers = '') {
    put(
      `${app}/src/release.ts`,
      `import * as sdk from ${JSON.stringify(source)}
type Namespace = typeof sdk
${helpers}
export default { fetch: () => Response.json(${expression}) }
`,
    )
  }
  for (const [specifier, helper] of [
    ['better-auth', 'getBaseURL'],
    ['@kit/auth/factory', 'hashVerificationIdentifier'],
  ] as const) {
    put(`${app}/wrangler.toml`, distinctRelease)
    useNamespace(specifier, `typeof sdk.${helper}`)
    await core()
    useReleaseAlias(Bun.resolveSync(specifier, join(root, app)))
    useNamespace(aliasSource, `typeof sdk[${JSON.stringify(helper)}]`)
    await core()
  }
  put(`${app}/wrangler.toml`, distinctRelease)
  useNamespace(
    'better-auth',
    'typeof sdk.getBaseURL + parameter({ betterAuth: 1 }) + local()',
    `function parameter(sdk) { return sdk.betterAuth }
function local() {
  { const { sdk } = { sdk: { betterAuth: 2 } }; return sdk.betterAuth }
}`,
  )
  await core()
  useReleaseAlias(Bun.resolveSync('@kit/auth/factory', join(root, app)))
  // With the Kit alias, statically reading the factory,
  // passing the namespace to another function or computing the key are all unsafe.
  for (const expression of [
    'typeof sdk.createBetterAuth',
    'Object.keys(sdk)',
    "sdk[new URL('https://example.invalid/get').pathname.slice(1)]",
  ]) {
    useNamespace(aliasSource, expression)
    await core(missingDependency)
  }

  // Transparent no_bundle source is emitted without an esbuild metafile.
  put(`${app}/src/plain-worker.mjs`, 'export default { fetch: () => new Response("unbundled") }\n')
  put(
    `${app}/wrangler.toml`,
    workerConfig.replace(
      'main = "src/worker.ts"',
      'main = "src/plain-worker.mjs"\nno_bundle = true',
    ),
  )
  await core({ omits: passed })

  // Prebuilding removes the dependency edge. An opaque input cannot certify no auth.
  const prebuiltSource = `${app}/build/inline-worker.ts`
  put(
    prebuiltSource,
    `import { betterAuth } from 'better-auth/minimal'
export default { fetch: (request) => betterAuth({}).handler(request) }
`,
  )
  const prebuilt = await Bun.build({
    entrypoints: [join(root, prebuiltSource)],
    outdir: join(root, app, 'dist'),
    naming: 'worker.mjs',
    target: 'node',
    minify: true,
  })
  assert.ok(prebuilt.success)
  assert.doesNotMatch(
    readFileSync(join(root, app, 'dist/worker.mjs'), 'utf8'),
    /\bfrom\s*['"]better-auth/,
  )
  const opaqueWorker =
    /Cannot inventory opaque Worker inputs.*outside dist\/build without build\.command/
  for (const noBundle of [false, true]) {
    put(
      `${app}/wrangler.toml`,
      workerConfig.replace(
        'main = "src/worker.ts"',
        `main = "dist/worker.mjs"\nno_bundle = ${noBundle}`,
      ),
    )
    await core(opaqueWorker)
  }
  const workspaceOutput = 'packages/alternate-issuer/dist/worker.mjs'
  mkdirSync(dirname(join(root, workspaceOutput)), { recursive: true })
  copyFileSync(join(root, app, 'dist/worker.mjs'), join(root, workspaceOutput))
  useReleaseImport(aliasSource, 'default')
  useReleaseAlias(join(root, workspaceOutput))
  await core(/Cannot inventory opaque Worker inputs: .* is a deployed workspace output/)
  put(`${app}/wrangler.toml`, `${workerConfig}\n[build]\ncommand = "touch build-ran"\n`)
  await core({
    refuses: opaqueWorker,
    after: () => assert.equal(existsSync(join(root, app, 'build-ran')), false),
  })
  put(`${app}/wrangler.toml`, workerConfig)

  // A runtime import of the same declared workspace cannot bypass enrollment.
  put(
    `${app}/src/worker.ts`,
    `import { alternateIssuer } from '@fixture/alternate-issuer'
export default { fetch: (request, env) => alternateIssuer(env).handler(request) }
`,
  )
  await core(missingDependency)
  json(`${app}/package.json`, {
    ...unenrolled,
    dependencies: { ...unenrolled.dependencies, 'better-auth': '*' },
  })
  await core(
    /kitBetterAuth must name the sole shipping createBetterAuth export.*runtime modules: none/,
  )

  // An installed wrapper's normal dist directory is not a first-party opaque build,
  // but a live edge from it to the server factory still requires enrollment.
  const installedWrapper = '@fixture/installed-issuer'
  const installedPath = `${app}/node_modules/${installedWrapper}`
  const installedDependencies = { [installedWrapper]: '1.0.0' }
  const wrapperDependencies = { 'better-auth': '*' }
  json(`${installedPath}/package.json`, {
    name: installedWrapper,
    exports: './dist/index.mjs',
    dependencies: wrapperDependencies,
  })
  json(`${app}/package.json`, { ...productManifest, dependencies: installedDependencies })
  json('bun.lock', {
    lockfileVersion: 1,
    workspaces: {
      ...workspaces,
      [app]: { name: 'product-fixture', dependencies: installedDependencies },
    },
    packages: {
      ...packages,
      [installedWrapper]: row(`${installedWrapper}@1.0.0`, { dependencies: wrapperDependencies }),
    },
  })
  put(
    `${installedPath}/dist/index.mjs`,
    `import { betterAuth } from 'better-auth'
export function issuer() { return betterAuth({}) }
`,
  )
  put(
    `${app}/src/worker.ts`,
    `import { issuer } from '${installedWrapper}'
export default { fetch: (request) => issuer().handler(request) }
`,
  )
  await core(missingDependency)

  json('packages/nested-consumer/package.json', {
    name: 'nested-consumer',
    dependencies: { bridge: '*' },
  })
  json('bun.lock', {
    lockfileVersion: 1,
    workspaces: {
      ...workspaces,
      'packages/nested-consumer': { name: 'nested-consumer', dependencies: { bridge: '*' } },
    },
    packages: {
      ...packages,
      bridge: row('bridge@1.0.0', { dependencies: { 'better-auth': otherVersion } }),
      'bridge/better-auth': row(`better-auth@${otherVersion}`),
    },
  })
  await core(
    /multiple effective better-auth versions in bun.lock:\n0\.0\.1: packages\/nested-consumer\n\S+: apps\/product-fixture/,
  )
}
