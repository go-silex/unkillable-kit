import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyRunner, RUNNER, testE2eJourneysOnly, testE2eWorkflow } from './lib/test-e2e-workflow'

const original = 'USER_SECRET=unchanged\n'
const appDotenv = 'CLOUDFLARE_ENV=production\n'

// Stub executable boundaries, while binding real loopback sockets for readiness and collisions.
const program = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const rawArgs = process.argv.slice(2)
const args = ['--no-install', '--no-env-file'].includes(rawArgs[0]) ? rawArgs.slice(1) : rawArgs
const { FIXTURE, FAIL_AT, SIGNAL, E2E_API_URL, E2E_BASE_URL, E2E_FULL, VITE_API_URL, E2E_ARTIFACTS_DIR, CLOUDFLARE_ENV, NO_COLOR, FORCE_COLOR } = process.env
const isWrangler = basename(process.argv[1]) === 'wrangler'
const entry = args[0].endsWith('/scripts/seed-local.ts') ? 'scripts/seed-local.ts' : args[0]
const task = isWrangler ? 'wrangler-' + entry : entry === 'vite' ? 'vite-' + args[1] : args.at(-1).endsWith('/scripts/e2e-design-system.ts') ? 'journeys' : entry
if (isWrangler && ['.env', '.env.local'].some(file => existsSync(file) && readFileSync(file, 'utf8').includes('CLOUDFLARE_ENV=production'))) {
  console.error('fixture selected the wrong Wrangler environment')
  process.exit(41)
}
appendFileSync(join(FIXTURE, 'calls'), JSON.stringify({ task, args, rawArgs, cwd: process.cwd(), E2E_API_URL, E2E_BASE_URL, E2E_FULL, VITE_API_URL, E2E_ARTIFACTS_DIR, CLOUDFLARE_ENV, NO_COLOR, FORCE_COLOR }) + '\\n')
if (task === FAIL_AT && task !== 'journeys') { console.error('fixture failure: ' + task); process.exit(23) }
if (task === 'wrangler-dev' || task === 'vite-preview') {
  if (task === 'wrangler-dev') writeFileSync(join(FIXTURE, 'vars-seen'), readFileSync(args[args.indexOf('--env-file') + 1]))
  const port = Number(args[args.indexOf('--port') + 1])
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch() { return new Response('ok') } })
  let descendant
  if (task === 'vite-preview') {
    const childCode = "const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.env.FIXTURE + '/descendant-stopped', 'yes'); process.exit(0) }); fs.writeFileSync(process.env.FIXTURE + '/descendant-ready', 'yes'); setInterval(() => {}, 1000)"
    descendant = Bun.spawn([process.execPath, '-e', childCode], { env: process.env, stdout: 'ignore', stderr: 'ignore' })
    while (!existsSync(join(FIXTURE, 'descendant-ready'))) await Bun.sleep(5)
  }
  writeFileSync(join(FIXTURE, task + '.pid'), String(process.pid))
  const url = 'http://127.0.0.1:' + port
  // Emit escapes even when the runner asks for plain logs.
  console.log(task === 'wrangler-dev'
    ? 'Ready on \\x1b]8;;' + url + '\\x07' + url + '\\x1b]8;;\\x1b\\\\'
    : '  ➜  \\x1b[1mLocal\\x1b[22m:   \\x1b[36mhttp://127.0.0.1:\\x1b[1m' + port + '\\x1b[22m/\\x1b[39m')
  process.on('SIGTERM', async () => { server.stop(true); if (descendant) await descendant.exited; process.exit(0) })
} else if (task === 'journeys') {
  writeFileSync(join(E2E_ARTIFACTS_DIR, 'trace.zip'), 'fixture trace')
  if (task === FAIL_AT) { console.error('fixture failure: ' + task); process.exit(23) }
  if (SIGNAL) { process.kill(process.ppid, SIGNAL); await Bun.sleep(2000) }
}
`

interface Call {
  task: string
  args: string[]
  rawArgs: string[]
  cwd: string
  E2E_API_URL: string
  E2E_BASE_URL: string
  E2E_FULL: string
  VITE_API_URL: string
  E2E_ARTIFACTS_DIR: string
  CLOUDFLARE_ENV?: string
  NO_COLOR?: string
  FORCE_COLOR?: string
}

async function reservePort() {
  const server = createServer()
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
  await promise
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { server, port: address.port }
}

function expectedExit(failAt: string, signal: string, refused: boolean) {
  if (refused) return 1
  if (signal) return signal === 'SIGINT' ? 130 : 143
  if (failAt === 'wrangler-dev' || failAt === 'vite-preview') return 1
  return failAt ? 23 : 0
}

function assertEnvironment(calls: Call[], apiUrl: string, webUrl: string, artifacts: string) {
  for (const call of calls) {
    assert.equal(call.E2E_API_URL, apiUrl)
    assert.equal(call.E2E_BASE_URL, webUrl)
    assert.equal(call.VITE_API_URL, apiUrl)
    assert.equal(call.E2E_FULL, '1')
    assert.equal(call.E2E_ARTIFACTS_DIR, artifacts)
    assert.equal(call.CLOUDFLARE_ENV, undefined)
    if (call.task === 'wrangler-dev' || call.task === 'vite-preview') {
      assert.equal(call.NO_COLOR, '1')
      assert.equal(call.FORCE_COLOR, undefined)
    }
    if (['playwright-core', 'vite-build', 'vite-preview'].includes(call.task))
      assert.equal(call.rawArgs[0], '--no-install')
  }
  assert.deepEqual(calls[0].args, ['playwright-core', 'install', 'chromium', '--only-shell'])
}

function assertIsolation(calls: Call[], tree: string, webUrl: string, failAt: string) {
  const build = calls.find((call) => call.task === 'vite-build')
  const migrate = calls.find((call) => call.task === 'wrangler-d1')
  const seed = calls.find((call) => call.task === 'scripts/seed-local.ts')
  const api = calls.find((call) => call.task === 'wrangler-dev')
  const web = calls.find((call) => call.task === 'vite-preview')
  if (seed && migrate) assert.equal(seed.args.at(-1), migrate.args.at(-1))
  for (const call of [migrate, api]) {
    if (!call) continue
    const config = call.args[call.args.indexOf('--config') + 1]
    assert.equal(config, join(tree, 'apps/example-api/wrangler.toml'))
    assert.equal(call.args[call.args.indexOf('--env-file') + 1], join(call.cwd, 'vars.env'))
    assert.ok(call.cwd.startsWith(join(tree, 'kit-e2e-')), 'Wrangler must not load app dotenv')
  }
  if (api && seed) {
    assert.ok(api.args.includes('--local'), 'Wrangler must disable remote bindings')
    assert.equal(api.args[api.args.indexOf('--persist-to') + 1], seed.args.at(-1))
    if (failAt !== 'wrangler-dev')
      assert.ok(readFileSync(join(tree, 'vars-seen'), 'utf8').includes(`CORS_ORIGINS=${webUrl}\n`))
  }
  if (build && web) assert.equal(build.args.at(-1), web.args.at(-1))
  for (const call of [build, migrate])
    if (call)
      assert.equal(existsSync(call.args.at(-1)!), false, 'temporary build and state removed')
}

function assertOutcome(calls: Call[], tree: string, artifacts: string, failAt: string) {
  const ranSuite = !failAt || failAt === 'journeys'
  const suite = calls.find((call) => call.task === 'journeys')
  assert.equal(suite !== undefined, ranSuite)
  if (suite) {
    // Launched from Root under the gate configuration, never through an App manifest script.
    assert.deepEqual(suite.rawArgs.slice(0, -1), [
      '--no-env-file',
      '--config=config/kit/bunfig.gates.toml',
      '--no-install',
    ])
    assert.equal(suite.cwd, tree)
    assert.equal(readFileSync(join(artifacts, 'trace.zip'), 'utf8'), 'fixture trace')
  }
  for (const task of ['wrangler-dev', 'vite-preview']) {
    const path = join(tree, `${task}.pid`)
    if (existsSync(path)) {
      assert.throws(() => process.kill(Number(readFileSync(path, 'utf8')), 0), { code: 'ESRCH' })
      if (task === 'vite-preview')
        assert.equal(readFileSync(join(tree, 'descendant-stopped'), 'utf8'), 'yes')
    }
  }
}

type UrlMode = '' | 'api-localhost' | 'web-localhost' | 'conflict'

function fixtureUrls(apiPort: number, webPort: number, mode: UrlMode, invalidUrl: boolean) {
  const host = mode === 'api-localhost' || mode === 'web-localhost' ? 'localhost' : '127.0.0.1'
  const apiUrl = `http://${host}:${apiPort}`
  const webUrl = `http://${host}:${webPort}`
  const apiOverride = mode === 'web-localhost' ? undefined : apiUrl
  const webOverride = mode === 'conflict' ? `http://localhost:${webPort}` : webUrl
  return {
    apiUrl,
    webUrl,
    env: {
      E2E_API_URL: invalidUrl ? 'https://example.com' : apiOverride,
      E2E_BASE_URL: mode === 'api-localhost' ? undefined : webOverride,
    },
  }
}

async function scenario(
  failAt = '',
  signal = '',
  occupied = false,
  invalidUrl = false,
  mode: UrlMode = '',
) {
  const apiSocket = await reservePort()
  const webSocket = await reservePort()
  if (!occupied) await new Promise<void>((resolve) => apiSocket.server.close(() => resolve()))
  await new Promise<void>((resolve) => webSocket.server.close(() => resolve()))
  const tree = mkdtempSync(join(tmpdir(), 'kit-e2e-fixture-'))
  const artifacts = join(tree, 'artifacts')
  const {
    apiUrl,
    webUrl,
    env: urlOverrides,
  } = fixtureUrls(apiSocket.port, webSocket.port, mode, invalidUrl)
  const refused = occupied || invalidUrl || mode === 'conflict'
  try {
    copyRunner(tree)
    for (const dir of ['apps/example-api/node_modules/.bin', 'bin', 'artifacts'])
      mkdirSync(join(tree, dir), { recursive: true })
    writeFileSync(join(tree, 'apps/example-api/.dev.vars'), original)
    for (const name of ['.env', '.env.local'])
      writeFileSync(join(tree, 'apps/example-api', name), appDotenv)
    writeFileSync(join(tree, 'apps/example-api/node_modules/.bin/wrangler'), program, {
      mode: 0o700,
    })
    for (const tool of ['bun', 'bunx'])
      writeFileSync(join(tree, 'bin', tool), program, { mode: 0o700 })
    const result = spawnSync(process.execPath, ['--no-env-file', 'run', RUNNER], {
      cwd: tree,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: `${join(tree, 'bin')}:${process.env.PATH ?? ''}`,
        FIXTURE: tree,
        FAIL_AT: failAt,
        SIGNAL: signal,
        FORCE_COLOR: '1',
        NO_COLOR: '',
        TMPDIR: tree,
        CHROME_PATH: '',
        E2E_API_PORT: String(apiSocket.port),
        E2E_WEB_PORT: String(webSocket.port),
        ...urlOverrides,
        CLOUDFLARE_ENV: 'production',
        E2E_ARTIFACTS_DIR: artifacts,
      },
    })
    const expected = expectedExit(failAt, signal, refused)
    assert.equal(
      result.status,
      expected,
      `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`,
    )
    assert.equal(readFileSync(join(tree, 'apps/example-api/.dev.vars'), 'utf8'), original)
    for (const name of ['.env', '.env.local'])
      assert.equal(readFileSync(join(tree, 'apps/example-api', name), 'utf8'), appDotenv)
    const calls: Call[] = existsSync(join(tree, 'calls'))
      ? readFileSync(join(tree, 'calls'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
    if (refused) assert.equal(calls.length, 0)
    else {
      assertEnvironment(calls, apiUrl, webUrl, artifacts)
      assertIsolation(calls, tree, webUrl, failAt)
      assertOutcome(calls, tree, artifacts, failAt)
    }
  } finally {
    if (occupied) await new Promise<void>((resolve) => apiSocket.server.close(() => resolve()))
    rmSync(tree, { recursive: true, force: true })
  }
}

const cases = [
  ['readiness with ANSI-formatted server output', '', '', false, false],
  ['base URL alone derives localhost API', '', '', false, false, 'web-localhost'],
  ['API URL alone derives localhost base', '', '', false, false, 'api-localhost'],
  ['conflicting loopback hosts refused', '', '', false, false, 'conflict'],
  ['browser install failure', 'playwright-core', '', false, false],
  ['build failure', 'vite-build', '', false, false],
  ['migration failure', 'wrangler-d1', '', false, false],
  ['seed failure', 'scripts/seed-local.ts', '', false, false],
  ['API startup failure', 'wrangler-dev', '', false, false],
  ['web startup failure', 'vite-preview', '', false, false],
  ['suite failure', 'journeys', '', false, false],
  ['occupied port refused', '', '', true, false],
  ['remote endpoint refused', '', '', false, true],
  ['SIGINT cleanup', '', 'SIGINT', false, false],
  ['SIGTERM cleanup', '', 'SIGTERM', false, false],
] as const
let failures = 0
for (const [name, failAt, signal, occupied, invalidUrl, mode] of cases) {
  try {
    await scenario(failAt, signal, occupied, invalidUrl, mode)
    console.log(`  PASS: ${name}`)
  } catch (error) {
    failures++
    console.error(`  FAIL: ${name}`, error)
  }
}
try {
  await testE2eJourneysOnly()
  console.log('  PASS: journeys alone await their servers on non-default ports')
} catch (error) {
  failures++
  console.error('  FAIL: journeys alone', error)
}
try {
  testE2eWorkflow()
} catch (error) {
  failures++
  console.error('  FAIL: workflow', error)
}
console.log(`\ne2e-ci self-test: ${cases.length + 2 - failures} passed, ${failures} failed`)
if (failures) process.exitCode = 1
