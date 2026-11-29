// Local/CI orchestrator for design-system smoke. Not part of validate:full or pre-push.
import { type ChildProcess, spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const API = join(ROOT, 'apps/example-api')
const WEB = join(ROOT, 'apps/example-web')
const API_PORT = process.env.E2E_API_PORT || '8787'
const WEB_PORT = process.env.E2E_WEB_PORT || '5173'
const API_URL = process.env.E2E_API_URL || `http://127.0.0.1:${API_PORT}`
const BASE_URL = process.env.E2E_BASE_URL || `http://127.0.0.1:${WEB_PORT}`
const TEMP = process.env.TMPDIR || '/tmp'
const API_LOG = join(TEMP, `kit-e2e-api.${process.pid}.log`)
const WEB_LOG = join(TEMP, `kit-e2e-web.${process.pid}.log`)
const DEV_VARS = join(API, '.dev.vars')

interface Running {
  child: ChildProcess
  done: Promise<number>
}

function launch(
  command: string,
  args: string[],
  cwd: string,
  log?: string,
  output: 'normal' | 'quiet' | 'stderr' = 'normal',
): Running {
  const fd = log ? openSync(log, 'w') : undefined
  try {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, E2E_API_URL: API_URL, E2E_BASE_URL: BASE_URL, PWD: cwd },
      stdio:
        fd === undefined
          ? output === 'stderr'
            ? ['ignore', process.stderr, 'inherit']
            : output === 'quiet'
              ? ['inherit', 'inherit', 'ignore']
              : 'inherit'
          : ['ignore', fd, fd],
    })
    const { promise, resolve } = Promise.withResolvers<number>()
    child.once('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT'
      const message = `${command}: ${missing ? 'command not found' : error.message}`
      if (log) appendFileSync(log, `${message}\n`)
      else if (output === 'normal') console.error(message)
      resolve(missing ? 127 : 126)
    })
    child.once('exit', (code, signal) =>
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)),
    )
    return { child, done: promise }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

class CommandExit extends Error {
  constructor(readonly code: number) {
    super(`command exited ${code}`)
  }
}

async function main(): Promise<void> {
  process.chdir(ROOT)
  let backup: string | undefined
  let created = false
  const servers: Running[] = []
  function startServer(args: string[], cwd: string, log: string): void {
    try {
      servers.push(launch('bunx', args, cwd, log))
    } catch (error) {
      // Redirection failure in the old background job did not skip readiness checks.
      console.error(error)
    }
  }

  // Like the Bash trap, let the active foreground command finish and use its
  // status, even if successful. Never advance the workflow after the signal.
  let interrupted = false
  const interrupt = () => {
    interrupted = true
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  async function foreground(
    command: string,
    args: string[],
    cwd = ROOT,
    output: 'normal' | 'quiet' | 'stderr' = 'normal',
  ): Promise<number> {
    const code = await launch(command, args, cwd, undefined, output).done
    if (interrupted) throw new CommandExit(code)
    return code
  }
  async function run(command: string, args: string[], cwd = ROOT): Promise<void> {
    const code = await foreground(command, args, cwd)
    if (code !== 0) throw new CommandExit(code)
  }
  async function pollOk(url: string, label: string): Promise<void> {
    for (let attempt = 0; attempt < 90; attempt++) {
      if (
        (await foreground('curl', ['-fsS', '-m', '2', '-o', '/dev/null', url], ROOT, 'quiet')) === 0
      ) {
        console.log(`e2e-ci: ready ${label} (${url})`)
        return
      }
      await run('sleep', ['1'])
    }
    console.error(`e2e-ci: timeout waiting for ${label} (${url})`)
    for (const [log, name, count] of [
      [API_LOG, 'api', '-80'],
      [WEB_LOG, 'web', '-40'],
    ]) {
      if (!statSync(log, { throwIfNoEntry: false })?.isFile()) continue
      console.error(`--- ${name} log (tail) ---`)
      await foreground('tail', [count, log], ROOT, 'stderr')
    }
    throw new CommandExit(1)
  }
  try {
    console.log('e2e-ci: install playwright chromium (if needed)')
    await run('bunx', ['playwright-core', 'install', 'chromium'], WEB)

    console.log('e2e-ci: write isolated .dev.vars for this run (restore user file on exit)')
    if (statSync(DEV_VARS, { throwIfNoEntry: false })?.isFile()) {
      const path = `${DEV_VARS}.e2e-bak.${process.pid}`
      copyFileSync(DEV_VARS, path)
      backup = path
    } else created = true
    // Complete Kit-local file; a partial overwrite risks losing required keys.
    writeFileSync(
      DEV_VARS,
      `ENVIRONMENT=development
BETTER_AUTH_SECRET=dev-better-auth-secret-change-me-32c!!
BETTER_AUTH_URL=${API_URL}
CORS_ORIGINS=http://127.0.0.1:${WEB_PORT},http://localhost:${WEB_PORT}
DEMO_USER_EMAIL=demo@kit.local
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
EMAIL_TRANSPORT=log
PRESIGN_MODE=mock
`,
    )
    console.log('e2e-ci: migrate + seed D1 local')
    await run('bun', ['run', 'db:migrate'])
    await run('bun', ['run', 'db:seed'])

    console.log(`e2e-ci: start example-api (:${API_PORT})`)
    startServer(['wrangler', 'dev', '--ip', '127.0.0.1', '--port', API_PORT], API, API_LOG)
    console.log(`e2e-ci: start example-web (:${WEB_PORT}) proxy→${API_URL}`)
    startServer(['vite', '--host', '127.0.0.1', '--port', WEB_PORT, '--strictPort'], WEB, WEB_LOG)
    await pollOk(`${API_URL}/health`, 'API')
    await pollOk(`${BASE_URL}/`, 'web')

    console.log('e2e-ci: run design-system smoke')
    await run('bun', ['run', 'test:e2e:design-system'])
    console.log('e2e-ci: OK')
  } finally {
    try {
      for (const { child, done } of servers) {
        child.kill()
        await done
      }
      if (backup && statSync(backup, { throwIfNoEntry: false })?.isFile())
        renameSync(backup, DEV_VARS)
      else if (created && statSync(DEV_VARS, { throwIfNoEntry: false })?.isFile()) rmSync(DEV_VARS)
    } finally {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', interrupt)
    }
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
