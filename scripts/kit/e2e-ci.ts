import { type ChildProcess, spawn } from 'node:child_process'
import { setDefaultResultOrder } from 'node:dns'
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { constants, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const API = join(ROOT, 'apps/example-api')
const WRANGLER = join(API, 'node_modules/.bin/wrangler')
const SEED = join(API, 'scripts/seed-local.ts')
const WEB = join(ROOT, 'apps/example-web')
const JOURNEYS = require.resolve('../../apps/example-web/scripts/e2e-design-system')
const GATE_FLAGS = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']
setDefaultResultOrder('ipv4first')

function endpoint(
  portValue: string | undefined,
  urlValue: string | undefined,
  fallback: number,
  label: string,
  defaultHost: string,
) {
  const url = urlValue ? new URL(urlValue) : undefined
  if (
    url &&
    (url.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash)
  ) {
    throw new Error(`${label} must be a loopback HTTP origin`)
  }
  const port = portValue ?? (url ? url.port || '80' : String(fallback))
  if (
    !/^[0-9]+$/.test(port) ||
    Number(port) < 1 ||
    Number(port) > 65535 ||
    (url && Number(url.port || '80') !== Number(port))
  ) {
    throw new Error(`${label} port is invalid or disagrees with its URL`)
  }
  return { port: String(Number(port)), url: url?.origin ?? `http://${defaultHost}:${Number(port)}` }
}

interface Running {
  child: ChildProcess
  done: Promise<number>
  exited: boolean
}
class CommandExit extends Error {
  constructor(readonly code: number) {
    super(`command exited ${code}`)
  }
}

function endpoints() {
  const { E2E_API_PORT, E2E_API_URL, E2E_WEB_PORT, E2E_BASE_URL } = process.env
  const override = E2E_API_URL || E2E_BASE_URL
  const host = override ? new URL(override).hostname : '127.0.0.1'
  const api = endpoint(E2E_API_PORT, E2E_API_URL, 8787, 'E2E_API_URL', host)
  const web = endpoint(E2E_WEB_PORT, E2E_BASE_URL, 5173, 'E2E_BASE_URL', host)
  if (new URL(api.url).hostname !== new URL(web.url).hostname)
    throw new Error('API and web URLs must use the same loopback hostname')
  if (api.port === web.port) throw new Error('API and web ports must differ')
  return { api, web }
}

async function main() {
  const { api, web } = endpoints()
  Object.assign(process.env, { E2E_API_URL: api.url, E2E_BASE_URL: web.url })
  let signal: NodeJS.Signals | undefined
  if (process.argv[2] === '--journeys-only') {
    // Servers started by the caller may still be booting.
    await ready('API', `${api.url}/health`)
    await ready('web', `${web.url}/`)
    return import(JOURNEYS)
  }
  const work = mkdtempSync(join(tmpdir(), 'kit-e2e-'))
  const artifacts = process.env.E2E_ARTIFACTS_DIR
    ? resolve(process.env.E2E_ARTIFACTS_DIR)
    : mkdtempSync(join(tmpdir(), 'kit-e2e-artifacts-'))
  const persist = join(work, 'state')
  const output = join(work, 'web')
  const vars = join(work, 'vars.env')
  const apiLog = join(work, 'api.log')
  const webLog = join(work, 'web.log')
  const children = new Set<Running>()
  let succeeded = false
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    E2E_FULL: '1',
    E2E_ARTIFACTS_DIR: artifacts,
    VITE_API_URL: api.url,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'true',
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
  }
  delete env.CLOUDFLARE_ENV
  const serverEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: '1' }
  delete serverEnv.FORCE_COLOR
  function killGroup(child: ChildProcess, sig: NodeJS.Signals) {
    if (!child.pid) return
    try {
      process.kill(-child.pid, sig)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  const interrupt = (sig: NodeJS.Signals) => {
    signal ??= sig
    for (const { child } of children) killGroup(child, 'SIGTERM')
  }
  const onInt = () => interrupt('SIGINT')
  const onTerm = () => interrupt('SIGTERM')
  process.on('SIGINT', onInt).on('SIGTERM', onTerm)
  function checkSignal() {
    if (signal) throw new CommandExit(128 + constants.signals[signal])
  }
  function launch(command: string, args: string[], cwd: string, log?: string): Running {
    checkSignal()
    const fd = log ? openSync(log, 'w') : undefined
    let child: ChildProcess
    try {
      child = spawn(command, command === 'bunx' ? ['--no-install', ...args] : args, {
        cwd,
        env: fd === undefined ? env : serverEnv,
        detached: true,
        stdio: fd === undefined ? 'inherit' : ['ignore', fd, fd],
      })
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    const { promise, resolve } = Promise.withResolvers<number>()
    const running: Running = { child, exited: false, done: promise }
    const finish = (code: number) => {
      if (running.exited) return
      running.exited = true
      // The wrapper has exited; terminate descendants before its group can be forgotten.
      killGroup(child, 'SIGTERM')
      killGroup(child, 'SIGKILL')
      children.delete(running)
      resolve(code)
    }
    child.once('error', (error) => {
      console.error(`${command}: ${error.message}`)
      finish(127)
    })
    child.once('exit', (code, sig) => finish(code ?? (sig ? 128 + constants.signals[sig] : 1)))
    children.add(running)
    return running
  }
  async function run(command: string, args: string[], cwd = ROOT) {
    const code = await launch(command, args, cwd).done
    checkSignal()
    if (code) throw new CommandExit(code)
  }
  async function freePort(port: string) {
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', () => reject(new Error(`port ${port} is already in use`)))
      server.listen(Number(port), '127.0.0.1', () =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    })
    checkSignal()
  }
  // `owned` is the server this run started; without it the caller's server is awaited.
  async function ready(
    label: string,
    url: string,
    owned?: { server: Running; log: string; marker: RegExp },
  ) {
    const deadline = Date.now() + (owned ? 90_000 : 30_000)
    const output = () => (owned ? readFileSync(owned.log, 'utf8') : '')
    let last = 'no server output yet'
    while (Date.now() < deadline) {
      checkSignal()
      if (owned?.server.exited) throw new Error(`${label} exited before readiness:\n${output()}`)
      // Do not probe a different process that acquired the port between the check and bind.
      if (!owned || owned.marker.test(Bun.stripANSI(output())))
        last = await fetch(url, { signal: AbortSignal.timeout(2000) }).then(
          (response) => (response.ok ? '' : `HTTP ${response.status}`),
          String,
        )
      if (!(last || owned?.server.exited)) {
        console.log(`e2e-ci: ready ${label} (${url})`)
        return
      }
      await Bun.sleep(200)
    }
    throw new Error(`timeout waiting for ${label} (${url}): ${last}\n${output()}`)
  }
  try {
    await freePort(api.port)
    await freePort(web.port)
    writeFileSync(
      vars,
      `ENVIRONMENT=development\nBETTER_AUTH_SECRET=dev-better-auth-secret-change-me-32c!!\nBETTER_AUTH_URL=${api.url}\nCORS_ORIGINS=${web.url}\nDEMO_USER_EMAIL=demo@kit.local\nSMTP_HOST=127.0.0.1\nSMTP_PORT=1025\nEMAIL_TRANSPORT=log\nPRESIGN_MODE=mock\n`,
    )
    console.log('e2e-ci: install playwright chromium (if needed)')
    if (!process.env.CHROME_PATH)
      await run('bunx', ['playwright-core', 'install', 'chromium', '--only-shell'], WEB)
    console.log('e2e-ci: build example-web')
    await run('bunx', ['vite', 'build', '--outDir', output], WEB)
    console.log('e2e-ci: migrate + seed isolated D1')
    const config = ['--config', join(API, 'wrangler.toml'), '--env-file', vars]
    await run(
      WRANGLER,
      [
        'd1',
        'migrations',
        'apply',
        'example-api-local',
        '--local',
        ...config,
        '--persist-to',
        persist,
      ],
      work,
    )
    await run('bun', ['--no-env-file', SEED, '--persist-to', persist], work)
    console.log(`e2e-ci: start example-api (:${api.port})`)
    const apiServer = launch(
      WRANGLER,
      [
        'dev',
        // Even a local dev server otherwise opens a remote session for Workers AI.
        '--local',
        '--ip',
        '127.0.0.1',
        '--port',
        api.port,
        '--persist-to',
        persist,
        ...config,
      ],
      work,
      apiLog,
    )
    await ready('API', `${api.url}/health`, {
      server: apiServer,
      log: apiLog,
      marker: new RegExp(`Ready on\\s+http://127\\.0\\.0\\.1:${api.port}(?:/|\\s|$)`, 'i'),
    })
    console.log(`e2e-ci: start example-web (:${web.port})`)
    const webServer = launch(
      'bunx',
      [
        'vite',
        'preview',
        '--host',
        '127.0.0.1',
        '--port',
        web.port,
        '--strictPort',
        '--outDir',
        output,
      ],
      WEB,
      webLog,
    )
    await ready('web', `${web.url}/`, {
      server: webServer,
      log: webLog,
      marker: new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${web.port}(?:/|\\s|$)`, 'i'),
    })
    console.log('e2e-ci: run browser journeys')
    // Spawned directly: the root command waits for the caller's servers, already proven here.
    await run('bun', [...GATE_FLAGS, JOURNEYS])
    succeeded = true
    console.log('e2e-ci: OK')
  } finally {
    const active = [...children]
    for (const { child } of active) killGroup(child, 'SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 200))
    for (const running of active) if (!running.exited) killGroup(running.child, 'SIGKILL')
    await Promise.all(active.map(({ done }) => done))
    process.off('SIGINT', onInt)
    process.off('SIGTERM', onTerm)
    rmSync(work, { recursive: true, force: true })
    if (!process.env.E2E_ARTIFACTS_DIR) {
      if (succeeded) rmSync(artifacts, { recursive: true, force: true })
      else console.error(`e2e-ci: artifacts preserved at ${artifacts}`)
    }
    checkSignal()
  }
}

try {
  await main()
} catch (error) {
  if (error instanceof CommandExit) process.exitCode = error.code
  else {
    console.error(error)
    process.exitCode = 1
  }
}
