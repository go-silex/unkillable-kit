import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const ENTRY = 'scripts/kit/e2e-ci.ts'
const CONFIG = 'config/kit/bunfig.gates.toml'
const VARS = 'apps/example-api/.dev.vars'
const ORIGINAL = 'LOCAL_ONLY=fixture\nKEEP_THIS=fixture\n'
const apiUrl = 'http://api.fixture.invalid:18787'
const baseUrl = 'http://web.fixture.invalid:15173'
const installLog = 'e2e-ci: install playwright chromium (if needed)'
const varsLog = 'e2e-ci: write isolated .dev.vars for this run (restore user file on exit)'
const migrateLog = 'e2e-ci: migrate + seed D1 local'
const startLog = [
  'e2e-ci: start example-api (:18787)',
  `e2e-ci: start example-web (:15173) proxy→${apiUrl}`,
]
const readyLog = [`e2e-ci: ready API (${apiUrl}/health)`, `e2e-ci: ready web (${baseUrl}/)`]
const smokeLog = 'e2e-ci: run design-system smoke'

// Fake only the executable boundary. No credentials, browsers, sockets or real DB.
const program = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const { FIXTURE, FAIL_AT, PROBE_MODE, PROBE_STATUS, E2E_API_URL, E2E_BASE_URL } = process.env
const executable = basename(process.argv[1])
const args = process.argv.slice(2)
const task = args[args[0] === 'run' ? 1 : 0]
const server = task === 'wrangler' || task === 'vite'
const emit = (name) => appendFileSync(join(FIXTURE, name), JSON.stringify({ args, cwd: process.cwd(), E2E_API_URL, E2E_BASE_URL }) + '\\n')
if (server) {
  emit(task)
  process.on('SIGTERM', () => process.exit(0))
  writeFileSync(join(FIXTURE, task + '.pid'), String(process.pid))
  console.log(task + ' fixture start')
  setInterval(() => {}, 1000)
} else if (executable === 'curl') {
  for (let i = 0; i < 100; i++) {
    if (['wrangler', 'vite'].every((app) => existsSync(join(FIXTURE, app + '.pid')))) break
    await Bun.sleep(5)
  }
  emit('probes')
  if (PROBE_MODE === 'timeout') process.exit(22)
  if (PROBE_MODE) {
    const path = (name) => join(FIXTURE, name)
    writeFileSync(path('curl.pid'), String(process.pid))
    process.kill(process.ppid, PROBE_MODE)
    await Bun.sleep(120)
    if (!readFileSync(path('apps/example-api/.dev.vars'), 'utf8').startsWith('ENVIRONMENT=development')) process.exit(99)
    for (const name of ['wrangler', 'vite']) process.kill(Number(readFileSync(path(name + '.pid'), 'utf8')), 0)
    writeFileSync(path('curl-finished'), PROBE_STATUS)
    process.exit(Number(PROBE_STATUS))
  }
} else {
  emit(task)
  if (task === 'db:migrate') writeFileSync(join(FIXTURE, 'vars-seen'), readFileSync('apps/example-api/.dev.vars'))
  if (task === FAIL_AT) {
    console.error('fixture failure: ' + task)
    process.exit({ 'playwright-core': 17, 'db:migrate': 23, 'db:seed': 29, 'test:e2e:design-system': 31 }[task])
  }
}
`

interface Call {
  args: string[]
  cwd: string
  E2E_API_URL: string
  E2E_BASE_URL: string
}

function assertCalls(tree: string, exit: number, probeMode: string): void {
  const installed = exit !== 17
  const migrated = installed && exit !== 23
  const seeded = migrated && exit !== 29
  const api = `${apiUrl}/health`
  const probes =
    probeMode === 'timeout' ? Array<string>(90).fill(api) : probeMode ? [api] : [api, `${baseUrl}/`]
  const expected = (cwd: string, args: string[]): Call => ({
    args,
    cwd: join(tree, cwd),
    E2E_API_URL: apiUrl,
    E2E_BASE_URL: baseUrl,
  })
  const commands: [name: string, calls: Call[]][] = [
    ['playwright-core', [expected('apps/example-web', ['playwright-core', 'install', 'chromium'])]],
    ['db:migrate', installed ? [expected('', ['run', 'db:migrate'])] : []],
    ['db:seed', migrated ? [expected('', ['run', 'db:seed'])] : []],
    [
      'test:e2e:design-system',
      seeded && !probeMode ? [expected('', ['run', 'test:e2e:design-system'])] : [],
    ],
    [
      'wrangler',
      seeded
        ? [
            expected('apps/example-api', [
              'wrangler',
              'dev',
              '--ip',
              '127.0.0.1',
              '--port',
              '18787',
            ]),
          ]
        : [],
    ],
    [
      'vite',
      seeded
        ? [
            expected('apps/example-web', [
              'vite',
              '--host',
              '127.0.0.1',
              '--port',
              '15173',
              '--strictPort',
            ]),
          ]
        : [],
    ],
    [
      'probes',
      seeded ? probes.map((url) => expected('', ['-fsS', '-m', '2', '-o', '/dev/null', url])) : [],
    ],
  ]
  for (const [name, wanted] of commands) {
    const path = join(tree, name)
    const actual = existsSync(path)
      ? readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
    assert.deepEqual(actual, wanted, name)
  }
}

function assertEffects(tree: string, hadVars: boolean, exit: number): void {
  const installed = exit !== 17
  const seeded = installed && exit !== 23 && exit !== 29
  const captured = join(tree, 'vars-seen')
  if (installed) {
    assert.equal(
      readFileSync(captured, 'utf8'),
      `ENVIRONMENT=development
BETTER_AUTH_SECRET=dev-better-auth-secret-change-me-32c!!
BETTER_AUTH_URL=${apiUrl}
CORS_ORIGINS=http://127.0.0.1:15173,http://localhost:15173
DEMO_USER_EMAIL=demo@kit.local
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
EMAIL_TRANSPORT=log
PRESIGN_MODE=mock
`,
    )
  } else assert.equal(existsSync(captured), false)
  if (hadVars) assert.equal(readFileSync(join(tree, VARS), 'utf8'), ORIGINAL)
  else assert.equal(existsSync(join(tree, VARS)), false)
  assert.ok(!readdirSync(join(tree, 'apps/example-api')).some((name) => name.includes('.e2e-bak.')))
  for (const name of ['wrangler', 'vite']) {
    const path = join(tree, `${name}.pid`)
    if (seeded)
      assert.throws(() => process.kill(Number(readFileSync(path, 'utf8')), 0), { code: 'ESRCH' })
    else assert.equal(existsSync(path), false)
  }
}

function scenario(
  failAt: string,
  hadVars: boolean,
  exit: number,
  expectedStdout: string[],
  probeMode = '',
  expectedProbeStatus = 0,
): void {
  const tree = mkdtempSync(join(tmpdir(), 'kit-e2e-fixture-'))
  try {
    for (const dir of [
      'scripts/kit',
      'config/kit',
      'apps/example-api',
      'apps/example-web',
      'bin',
    ]) {
      mkdirSync(join(tree, dir), { recursive: true })
    }
    for (const file of [ENTRY, CONFIG]) copyFileSync(join(ROOT, file), join(tree, file))
    if (hadVars) writeFileSync(join(tree, VARS), ORIGINAL)
    for (const tool of ['bun', 'bunx', 'curl'])
      writeFileSync(join(tree, 'bin', tool), program, { mode: 0o700 })
    // Exercise all 90 probes without a wall-clock wait; the runner still launches sleep.
    writeFileSync(join(tree, 'bin/sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const result = spawnSync(
      process.execPath,
      ['--no-env-file', `--config=${CONFIG}`, 'run', ENTRY],
      {
        cwd: tree,
        encoding: 'utf8',
        // Even with sleep stubbed, 90 probe subprocesses can be slow beside validate:full.
        timeout: probeMode === 'timeout' ? 60_000 : 3500,
        killSignal: 'SIGKILL',
        env: {
          ...process.env,
          PATH: `${join(tree, 'bin')}:${process.env.PATH ?? ''}`,
          FIXTURE: tree,
          FAIL_AT: failAt,
          TMPDIR: tree,
          E2E_API_PORT: '18787',
          E2E_WEB_PORT: '15173',
          E2E_API_URL: apiUrl,
          E2E_BASE_URL: baseUrl,
          PROBE_MODE: probeMode,
          PROBE_STATUS: String(expectedProbeStatus),
        },
      },
    )
    assert.equal(result.status, exit, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`)
    assert.equal(result.stdout, `${expectedStdout.join('\n')}\n`)
    assertCalls(tree, exit, probeMode)
    assertEffects(tree, hadVars, exit)
    assertProbe(tree, probeMode, expectedProbeStatus)
    assert.equal(result.stderr, expectedStderr(failAt, probeMode))
  } finally {
    for (const name of ['wrangler', 'vite', 'curl']) {
      const path = join(tree, `${name}.pid`)
      if (!existsSync(path)) continue
      try {
        process.kill(Number(readFileSync(path, 'utf8')), 'SIGKILL')
      } catch {
        // Runner already reaped this fixture child.
      }
    }
    rmSync(tree, { recursive: true, force: true })
  }
}

function assertProbe(tree: string, mode: string, code: number): void {
  if (!mode || mode === 'timeout') return
  assert.equal(readFileSync(join(tree, 'curl-finished'), 'utf8'), String(code))
  const pid = Number(readFileSync(join(tree, 'curl.pid'), 'utf8'))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}

function expectedStderr(failAt: string, mode: string): string {
  if (mode === 'timeout') {
    return `e2e-ci: timeout waiting for API (${apiUrl}/health)\n--- api log (tail) ---\nwrangler fixture start\n--- web log (tail) ---\nvite fixture start\n`
  }
  return failAt ? `fixture failure: ${failAt}\n` : ''
}

const startup = [installLog, varsLog, migrateLog]
const smoke = [...startup, ...startLog, ...readyLog, smokeLog]
const cases = [
  [
    'success with custom ports/URLs restores existing vars and stops both servers',
    '',
    true,
    0,
    [...smoke, 'e2e-ci: OK'],
  ],
  [
    'success without existing vars removes the generated file',
    '',
    false,
    0,
    [...smoke, 'e2e-ci: OK'],
  ],
  [
    'install failure exits before editing vars or running migrations',
    'playwright-core',
    true,
    17,
    [installLog],
  ],
  [
    'migration failure restores vars and skips seed, servers, and smoke',
    'db:migrate',
    true,
    23,
    startup,
  ],
  ['seed failure removes generated vars and never starts servers', 'db:seed', false, 29, startup],
  [
    'smoke failure preserves its status, restores vars, and stops both servers',
    'test:e2e:design-system',
    true,
    31,
    smoke,
  ],
  [
    'SIGTERM waits for and reaps a failing readiness probe',
    '',
    true,
    7,
    [...startup, ...startLog],
    'SIGTERM',
    7,
  ],
  [
    'SIGINT waits for and reaps a failing readiness probe',
    '',
    true,
    19,
    [...startup, ...startLog],
    'SIGINT',
    19,
  ],
  [
    'successful probe after signal cannot start smoke',
    '',
    true,
    0,
    [...startup, ...startLog],
    'SIGTERM',
    0,
  ],
  [
    'unready API exhausts exactly 90 probes and exits 1 with log tails',
    '',
    true,
    1,
    [...startup, ...startLog],
    'timeout',
    22,
  ],
] as const
let failures = 0
for (const [name, failAt, hadVars, exit, stdout, probeMode, probeStatus] of cases) {
  try {
    scenario(failAt, hadVars, exit, [...stdout], probeMode, probeStatus)
    console.log(`  PASS: ${name}`)
  } catch (error) {
    failures++
    console.error(`  FAIL: ${name}`, error)
  }
}
console.log(`\ne2e-ci self-test: ${cases.length - failures} passed, ${failures} failed`)
if (failures) process.exitCode = 1
